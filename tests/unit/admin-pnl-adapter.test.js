'use strict';

const { addDecimal, mapSummary, tradesCsv, createDashboardData } = require('../../src/admin/admin-pnl-adapter');

describe('measured P&L adapter', () => {
	it('preserves decimal precision and null marks, and maps daily drawdown from zero', () => {
		expect(addDecimal('9007199254740993.000000000000000001', '0.000000000000000009')).toBe('9007199254740993.00000000000000001');
		const result = mapSummary({ scanTruncated: true, summary: { realizedPnl: '0.3', unrealizedPnl: null, feesComplete: false,
			equitySeries: [
				{ date: '2026-01-01', realizedPnl: '-0.1', cumulativePnl: '-0.1' },
				{ date: '2026-01-02', realizedPnl: '0.3', cumulativePnl: '0.2' },
				{ date: '2026-01-03', realizedPnl: '-0.1', cumulativePnl: '0.1' },
			] } });
		expect(result.netPnl).toBeNull();
		expect(result.equity.map((row) => row.drawdown)).toEqual(['-0.1', '0', '-0.1']);
		expect(result.equity.map((row) => row.daily)).toEqual(['-0.1', '0.3', '-0.1']);
		expect(result.scanTruncated).toBe(true);
		expect(result.feesComplete).toBe(false);
	});

	it('escapes CSV cells and neutralizes spreadsheet formulas', () => {
		expect(tradesCsv([{ symbol: '=CMD()', qty: '1.000000000000000001', note: 'a,"b"' }], [
			{ key: 'symbol', label: 'Symbol' }, { key: 'qty', label: 'Qty' }, { key: 'note', label: 'Note' },
		])).toBe('"Symbol","Qty","Note"\r\n"\'=CMD()","1.000000000000000001","a,""b"""');
	});

	it('preserves filters through cursor pagination and rejects cross-environment responses', async () => {
		const urls = [];
		let wrongEnvironment = false;
		const get = async (url) => {
			urls.push(url);
			const params = new URL(url, 'http://localhost').searchParams;
			const environment = wrongEnvironment ? 'live' : params.get('environment');
			if (url.includes('/trades')) return { environment, trades: [], pagination: { nextCursor: params.has('cursor') ? null : 'abc' } };
			return { environment, summary: { realizedPnl: '0', unrealizedPnl: '0', equitySeries: [] }, positions: [] };
		};
		let current;
		const adapter = createDashboardData({ get, onChange: (value) => { current = value; } });
		await adapter.configure({ environment: 'demo', symbol: 'BTCUSDT', groupBy: 'origin' });
		await adapter.next();
		expect(urls.at(-1)).toContain('environment=demo&symbol=BTCUSDT&cursor=abc');
		await adapter.previous();
		expect(current.cursor).toBeNull();
		wrongEnvironment = true;
		await adapter.refresh();
		expect(current.status).toBe('error');
		adapter.dispose();
	});

	it('throttles events and cleans up timers, subscription and pending responses on disposal', async () => {
		jest.useFakeTimers();
		let handler;
		const unsubscribe = jest.fn();
		const onChange = jest.fn();
		let resolve;
		const get = jest.fn(() => new Promise((done) => { resolve = done; }));
		const adapter = createDashboardData({ get, onChange, subscribe: (_events, callback) => {
			handler = callback;
			return unsubscribe;
		} });
		adapter.setPolling(15);
		handler({ environment: 'live' });
		handler({ environment: 'testnet' });
		handler({ environment: 'testnet' });
		jest.advanceTimersByTime(1000);
		expect(get).toHaveBeenCalledTimes(4);
		const count = onChange.mock.calls.length;
		adapter.dispose();
		handler({ environment: 'testnet' });
		await adapter.refresh();
		resolve({ environment: 'testnet' });
		await Promise.resolve();
		jest.advanceTimersByTime(30000);
		expect(get).toHaveBeenCalledTimes(4);
		expect(onChange).toHaveBeenCalledTimes(count);
		expect(unsubscribe).toHaveBeenCalledTimes(1);
		jest.useRealTimers();
	});

	it('suppresses combined netPnl and equity series for mixed quote summaries while mapping totalsByQuote', () => {
		const result = mapSummary({
			summary: {
				quoteAsset: null,
				quoteAssets: ['BTC', 'USDT'],
				mixedQuoteAssets: true,
				quoteAssetComplete: true,
				realizedPnl: null,
				unrealizedPnl: null,
				equitySeries: [{ date: '2026-10-01', realizedPnl: '10.001', cumulativePnl: '10.001' }],
				totalsByQuote: {
					USDT: {
						quoteAsset: 'USDT',
						quoteAssetComplete: true,
						realizedPnl: '10',
						unrealizedPnl: '2',
						equitySeries: [{ date: '2026-10-01', realizedPnl: '10', cumulativePnl: '10' }],
					},
					BTC: {
						quoteAsset: 'BTC',
						quoteAssetComplete: true,
						realizedPnl: '0.001',
						unrealizedPnl: '0',
						equitySeries: [{ date: '2026-10-01', realizedPnl: '0.001', cumulativePnl: '0.001' }],
					},
				},
			},
		});
		expect(result.netPnl).toBeNull();
		expect(result.equity).toEqual([]);
		expect(result.totalsByQuote.USDT.netPnl).toBe('12');
		expect(result.totalsByQuote.BTC.netPnl).toBe('0.001');
		expect(result.totalsByQuote.USDT.equity[0].equity).toBe('10');
		expect(result.totalsByQuote.BTC.equity[0].equity).toBe('0.001');
	});
});
