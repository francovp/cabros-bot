const request = require('supertest');
const { assertWithinBudget } = require('../helpers/perfBudget');
const app = require('../../app');
const { getRoutes } = require('../../src/routes');
const { initializeNotificationServices, resetNotificationManagerForTesting } = require('../../src/controllers/webhooks/handlers/alert/alert');
const { analyzeSymbols } = require('../../src/controllers/webhooks/handlers/expandedAnalysisAlert/expandedAnalysisAlert');
const { tradingViewMcpService } = require('../../src/services/tradingview/TradingViewMcpService');

jest.mock('../../src/services/storage/SignalOutcomeService', () => ({
	isEnabled: jest.fn(() => true),
	recordSignal: jest.fn().mockResolvedValue('doc-id'),
}));

const signalOutcomeService = require('../../src/services/storage/SignalOutcomeService');

jest.mock('../../src/services/tradingview/TradingViewMcpService', () => ({
	tradingViewMcpService: {
		analyzeSymbolIdentifier: jest.fn(),
		callMultiTimeframeAnalysis: jest.fn(),
	},
}));describe('Expanded Analysis Alert endpoint', () => {
	let savedEnv;
	let mockTelegramSendMessage;
	let mockBot;
	let mockFetch;

	beforeEach(async () => {
		savedEnv = saveEnv();
		Object.assign(process.env, {
			WEBHOOK_API_KEY: 'test-key',
			ENABLE_TELEGRAM_BOT: 'true',
			ENABLE_WHATSAPP_ALERTS: 'false',
			BOT_TOKEN: 'test-bot-token',
			TELEGRAM_CHAT_ID: '123456789',
			EXPANDED_ANALYSIS_ALERT_SYMBOLS: '',
			TRADINGVIEW_MCP_DEFAULT_TIMEFRAME: '1D',
		});

		jest.clearAllMocks();
		resetNotificationManagerForTesting();

		mockTelegramSendMessage = jest.fn().mockResolvedValue({ message_id: 'tv-message-id' });
		mockBot = {
			telegram: {
				sendMessage: mockTelegramSendMessage,
				getMe: jest.fn().mockResolvedValue({ id: 123456789, username: 'TestBot' }),
			},
		};

		mockFetch = jest.fn().mockResolvedValue({
			ok: true,
			json: async () => ({ idMessage: 'wa-msg-456' }),
		});
		global.fetch = mockFetch;

		await initializeNotificationServices(mockBot);
		app.use('/api', getRoutes(mockBot));
	});

	afterEach(() => {
		restoreEnv(savedEnv);
		if (app._router && app._router.stack && app._router.stack.length > 0) {
			app._router.stack.pop();
		}
		delete global.fetch;
	});

	it('generates an expanded analysis report, sends it, and returns delivery results', async () => {
		tradingViewMcpService.analyzeSymbolIdentifier.mockResolvedValueOnce({
			symbol: 'NASDAQ:NVDA',
			price_data: {
				current_price: 219.51,
				change_percent: -1.8,
				volume: 70213090,
			},
			technical_indicators: {
				rsi: 57.8,
				sma20: 214.1,
				macd: 6.1,
				macd_signal: 7.2,
				atr: 7.69,
			},
		});

		const res = await request(app)
			.post('/api/webhook/expanded-analysis-alert')
			.set('x-api-key', 'test-key')
			.set('x-request-id', 'expanded-trace-42')
			.send({ symbols: ['NASDAQ:NVDA'], timeframe: '1D' })
			.expect(200);

		expect(res.body.success).toBe(true);
		expect(res.body.requestId).toBe('expanded-trace-42');
		expect(res.body.processingTimeMs).toBeGreaterThanOrEqual(0);
		expect(Number.isInteger(res.body.processingTimeMs)).toBe(true);
		// CB-219: the legacy field must be gone, not merely shadowed.
		expect(res.body).not.toHaveProperty('totalDurationMs');
		expect(res.body).not.toHaveProperty('totalDurationMs');
		expect(res.body.alertText).toContain('*🟡 NEUTROS*');
		expect(res.body.summary).toEqual({
			total: 1,
			analyzed: 1,
			error: 0,
			delivered: 1,
		});
		expect(res.body.deliveryResults).toEqual([
			expect.objectContaining({ success: true, channel: 'telegram', messageId: 'tv-message-id' }),
		]);
		expect(tradingViewMcpService.analyzeSymbolIdentifier).toHaveBeenCalledWith(expect.objectContaining({
			raw: 'NASDAQ:NVDA',
			exchange: 'NASDAQ',
			symbol: 'NVDA',
			timeframe: '1D',
		}));
		expect(mockTelegramSendMessage).toHaveBeenCalledTimes(1);
		expect(mockTelegramSendMessage.mock.calls[0][1]).toContain('ANÁLISIS AMPLIADO');
		expect(signalOutcomeService.recordSignal.mock.calls[0][0].priceSource).toBe('tradingview-mcp');
	});

	it('records SELL expanded-analysis signals with side-correct stop and target barriers', async () => {
		process.env.ENABLE_SIGNAL_OUTCOME_TRACKING = 'true';

		tradingViewMcpService.analyzeSymbolIdentifier.mockResolvedValueOnce({
			symbol: 'BINANCE:BTCUSDT',
			price_data: {
				current_price: 100,
				change_percent: -2.5,
			},
			technical_indicators: {
				rsi: 40,
				sma20: 102,
				macd: -1.2,
				macd_signal: -0.8,
				atr: 4,
			},
			market_sentiment: {
				overall_sentiment: 'Bearish',
			},
		});

		const res = await request(app)
			.post('/api/webhook/expanded-analysis-alert')
			.set('x-api-key', 'test-key')
			.send({ symbols: ['BINANCE:BTCUSDT'], timeframe: '1D' })
			.expect(200);

		expect(res.body.success).toBe(true);
		expect(signalOutcomeService.recordSignal).toHaveBeenCalledTimes(1);

		const recorded = signalOutcomeService.recordSignal.mock.calls[0][0];
		expect(recorded.side).toBe('SELL');
		expect(recorded.price).toBe(100);
		expect(recorded.stop).toBeGreaterThan(recorded.price); // SELL stop above entry
		expect(recorded.stop).toBe(106); // price + atr*1.5
		expect(recorded.target).toBeLessThan(recorded.price); // SELL target below entry
		expect(recorded.target).toBe(88); // price - atr*3

		// The delivered report must use the same SELL geometry as persistence.
		// Telegram sends MarkdownV2-escaped text, so compare escape-insensitively.
		const sentText = mockTelegramSendMessage.mock.calls[0][1];
		const unescaped = sentText.replace(/\\([_*\[\]()~`>#+\-=|{}.!])/g, '$1');
		expect(unescaped).toContain('- *Stop Loss sugerido:* $106.00');
		expect(unescaped).toContain('- *Target sugerido:* $88.00');
		expect(unescaped).toContain('- *Invalidación:* $6.00 por encima del precio actual');
	});

	it('routes expanded analysis delivery to requested channels only', async () => {
		process.env.ENABLE_WHATSAPP_ALERTS = 'true';
		process.env.WHATSAPP_API_URL = 'https://api.greenapi.com/waInstance123/';
		process.env.WHATSAPP_API_KEY = 'test-whatsapp-key';
		process.env.WHATSAPP_CHAT_ID = '120363000000000000@g.us';

		tradingViewMcpService.analyzeSymbolIdentifier.mockResolvedValueOnce({
			symbol: 'NASDAQ:NVDA',
			price_data: {
				current_price: 219.51,
				change_percent: -1.8,
			},
			technical_indicators: {
				rsi: 57.8,
				sma20: 214.1,
				macd: 6.1,
				macd_signal: 7.2,
			},
		});

		const res = await request(app)
			.post('/api/webhook/expanded-analysis-alert')
			.set('x-api-key', 'test-key')
			.send({
				symbols: ['NASDAQ:NVDA'],
				timeframe: '1D',
				channels: ['telegram'],
				telegramChatId: '-100999888777',
			})
			.expect(200);

		expect(res.body.requestedChannels).toEqual(['telegram']);
		expect(res.body.deliveredChannels).toEqual(['telegram']);
		expect(res.body.deliveryResults).toHaveLength(1);
		expect(mockTelegramSendMessage).toHaveBeenCalledWith(
			'-100999888777',
			expect.any(String),
			expect.any(Object),
		);
		expect(mockFetch).not.toHaveBeenCalled();
	});

	it('returns 504 when the expanded analysis alert deadline expires before analysis completes', async () => {
		process.env.EXPANDED_ANALYSIS_ALERT_TIMEOUT_MS = '5';
		tradingViewMcpService.analyzeSymbolIdentifier.mockImplementation(({ signal }) => {
			if (!signal) {
				return Promise.resolve({
					price_data: { current_price: 100 },
					technical_indicators: { rsi: 50 },
				});
			}

			return new Promise((resolve, reject) => {
				signal.addEventListener('abort', () => {
					reject(new Error(signal.reason?.message || 'deadline reached'));
				});
			});
		});

		const res = await request(app)
			.post('/api/webhook/expanded-analysis-alert')
			.set('x-api-key', 'test-key')
			.send({ symbols: ['NASDAQ:NVDA'], timeframe: '1D' })
			.expect(504);

		expect(res.body).toEqual(expect.objectContaining({
			success: false,
			code: 'EXPANDED_ANALYSIS_ALERT_TIMEOUT',
			timedOut: true,
			timeoutMs: 5,
		}));
		expect(res.body.processingTimeMs).toBeGreaterThanOrEqual(0);
		expect(Number.isInteger(res.body.processingTimeMs)).toBe(true);
		// CB-219: the legacy field must be gone, not merely shadowed.
		expect(res.body).not.toHaveProperty('totalDurationMs');
		expect(res.body).not.toHaveProperty('totalDurationMs');
		expect(res.body.results).toEqual([
			expect.objectContaining({
				symbol: 'NASDAQ:NVDA',
				status: 'timeout',
			}),
		]);
		expect(mockTelegramSendMessage).not.toHaveBeenCalled();
	});

	it('falls back to EXPANDED_ANALYSIS_ALERT_SYMBOLS when body symbols are empty', async () => {
		process.env.EXPANDED_ANALYSIS_ALERT_SYMBOLS = 'NASDAQ:AAPL';
		tradingViewMcpService.analyzeSymbolIdentifier.mockResolvedValueOnce({
			price_data: { current_price: 304.99, change_percent: 0.9 },
			technical_indicators: { rsi: 76.2, sma20: 296.5, macd: 2.3, macd_signal: 1.1 },
		});

		const res = await request(app)
			.post('/api/webhook/expanded-analysis-alert')
			.set('x-api-key', 'test-key')
			.send({ symbols: [] })
			.expect(200);

		expect(res.body.results[0]).toEqual(expect.objectContaining({
			symbol: 'NASDAQ:AAPL',
			status: 'analyzed',
		}));
	});

	it('collapses duplicate symbols into one MCP call and one report section (#874)', async () => {
		const requested = [];
		tradingViewMcpService.analyzeSymbolIdentifier.mockImplementation(async (input) => {
			requested.push(input.raw);
			return {
				price_data: { current_price: 100 },
				technical_indicators: { rsi: 50 },
			};
		});

		const res = await request(app)
			.post('/api/webhook/expanded-analysis-alert')
			.set('x-api-key', 'test-key')
			.send({ symbols: ['BINANCE:BTCUSDT', 'BINANCE:BTCUSDT', 'NASDAQ:NVDA'], timeframe: '1D' })
			.expect(200);

		expect(requested).toHaveLength(2);
		expect(requested).toEqual(['BINANCE:BTCUSDT', 'NASDAQ:NVDA']);
		expect(res.body.results).toHaveLength(2);
		expect(res.body.duplicatesRemoved).toBe(1);

		const btcRow = res.body.alertText.match(/BTCUSDT/g) || [];
		expect(btcRow.length).toBeGreaterThan(0);
		expect((res.body.alertText.match(/^BTCUSDT /gm) || [])).toHaveLength(1);
		expect((res.body.alertText.match(/^NVDA /gm) || [])).toHaveLength(1);
	});

	it('collapses exchange aliases that resolve to the same MCP venue (#874)', async () => {
		const requested = [];
		tradingViewMcpService.analyzeSymbolIdentifier.mockImplementation(async (input) => {
			requested.push(input.raw);
			return {
				price_data: { current_price: 100 },
				technical_indicators: { rsi: 50 },
			};
		});

		const res = await request(app)
			.post('/api/webhook/expanded-analysis-alert')
			.set('x-api-key', 'test-key')
			.send({ symbols: ['BATS:AAPL', 'NASDAQ:AAPL', 'NASDAQ_DLY:AAPL'], timeframe: '1D' })
			.expect(200);

		expect(requested).toEqual(['BATS:AAPL']);
		expect(res.body.results).toHaveLength(1);
		expect(res.body.duplicatesRemoved).toBe(2);
		// The retained entry keeps the caller's own venue; alias resolution stays outbound.
		expect(res.body.results[0].symbol).toBe('BATS:AAPL');
	});

	it('applies the 50-symbol cap after deduplication (#874)', async () => {
		const symbols = [
			...Array.from({ length: 60 }, () => 'BINANCE:BTCUSDT'),
			...Array.from({ length: 50 }, (_, index) => `NASDAQ:SYM${index}`),
		];

		tradingViewMcpService.analyzeSymbolIdentifier.mockResolvedValue({
			price_data: { current_price: 100 },
			technical_indicators: { rsi: 50 },
		});

		const res = await request(app)
			.post('/api/webhook/expanded-analysis-alert')
			.set('x-api-key', 'test-key')
			.send({ symbols });

		expect(res.status).toBe(400);
		expect(res.body.code).toBe('INVALID_REQUEST');
		expect(res.body.error).toContain('Too many symbols requested (max: 50)');
		expect(tradingViewMcpService.analyzeSymbolIdentifier).not.toHaveBeenCalled();
	});

	it('returns 400 when neither body symbols nor EXPANDED_ANALYSIS_ALERT_SYMBOLS are defined', async () => {
		const start = process.hrtime.bigint();
		const res = await request(app)
			.post('/api/webhook/expanded-analysis-alert')
			.set('x-api-key', 'test-key')
			.send({})
			.expect(400);
		const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
		assertWithinBudget('/api/webhook/expanded-analysis-alert', durationMs);

		expect(res.body).toEqual(expect.objectContaining({
			code: 'NO_SYMBOLS',
			error: 'No expanded analysis symbols provided. Pass body.symbols or set EXPANDED_ANALYSIS_ALERT_SYMBOLS.',
		}));
		expect(mockTelegramSendMessage).not.toHaveBeenCalled();
	});

	it('returns 400 for non-object request bodies instead of using env fallback symbols', async () => {
		process.env.EXPANDED_ANALYSIS_ALERT_SYMBOLS = 'NASDAQ:AAPL';

		const res = await request(app)
			.post('/api/webhook/expanded-analysis-alert')
			.set('x-api-key', 'test-key')
			.set('Content-Type', 'text/plain')
			.send('NASDAQ:NVDA')
			.expect(400);

		expect(res.body.code).toBe('INVALID_REQUEST');
		expect(res.body.error).toBe('request body must be a JSON object');
		expect(tradingViewMcpService.analyzeSymbolIdentifier).not.toHaveBeenCalled();
		expect(mockTelegramSendMessage).not.toHaveBeenCalled();
	});

	it('returns 400 for invalid symbol identifiers', async () => {
		const res = await request(app)
			.post('/api/webhook/expanded-analysis-alert')
			.set('x-api-key', 'test-key')
			.send({ symbols: ['NVDA'] })
			.expect(400);

		expect(res.body.code).toBe('INVALID_REQUEST');
		expect(res.body.error).toContain('EXCHANGE:SYMBOL');
		expect(mockTelegramSendMessage).not.toHaveBeenCalled();
	});

	it('returns 400 for non-string timeframes', async () => {
		const res = await request(app)
			.post('/api/webhook/expanded-analysis-alert')
			.set('x-api-key', 'test-key')
			.send({ symbols: ['NASDAQ:NVDA'], timeframe: 60 })
			.expect(400);

		expect(res.body.code).toBe('INVALID_REQUEST');
		expect(res.body.error).toBe('timeframe must be a string');
		expect(tradingViewMcpService.analyzeSymbolIdentifier).not.toHaveBeenCalled();
		expect(mockTelegramSendMessage).not.toHaveBeenCalled();
	});

	it('splits long reports into Telegram-sized messages', async () => {
		const symbols = Array.from({ length: 50 }, (_, index) => `NASDAQ:SYM${index + 1}`);
		tradingViewMcpService.analyzeSymbolIdentifier.mockImplementation(async () => ({
			price_data: {
				current_price: 219.51,
				change_percent: -1.8,
				volume: 70213090,
			},
			technical_indicators: {
				rsi: 57.8,
				sma20: 214.1,
				macd: 6.1,
				macd_signal: 7.2,
				atr: 7.69,
			},
		}));

		const res = await request(app)
			.post('/api/webhook/expanded-analysis-alert')
			.set('x-api-key', 'test-key')
			.send({ symbols, timeframe: '1D' })
			.expect(200);

		expect(res.body.summary).toEqual(expect.objectContaining({
			total: 50,
			analyzed: 50,
			delivered: 1,
		}));
		expect(mockTelegramSendMessage.mock.calls.length).toBeGreaterThan(1);
		mockTelegramSendMessage.mock.calls.forEach((call) => {
			expect(call[1].length).toBeLessThanOrEqual(4000);
		});
	});

	it('does not mount the old endpoint path', async () => {
		const removedEndpointPath = ['', 'api', ['tradingview', 'alert'].join('-')].join('/');

		await request(app)
			.post(removedEndpointPath)
			.set('x-api-key', 'test-key')
			.send({ symbols: ['NASDAQ:NVDA'], timeframe: '1D' })
			.expect(404);

		expect(tradingViewMcpService.analyzeSymbolIdentifier).not.toHaveBeenCalled();
		expect(mockTelegramSendMessage).not.toHaveBeenCalled();
	});

	it('returns 502 and skips delivery when all symbols fail', async () => {
		tradingViewMcpService.analyzeSymbolIdentifier.mockRejectedValueOnce(new Error('No data found'));

		const res = await request(app)
			.post('/api/webhook/expanded-analysis-alert')
			.set('x-api-key', 'test-key')
			.send({ symbols: ['NASDAQ:UNKNOWN'] })
			.expect(502);

		expect(res.body.success).toBe(false);
		expect(res.body.code).toBe('ALL_SYMBOLS_FAILED');
		expect(res.body.results).toEqual([
			expect.objectContaining({
				symbol: 'NASDAQ:UNKNOWN',
				status: 'error',
				error: 'No data found',
			}),
		]);
		expect(mockTelegramSendMessage).not.toHaveBeenCalled();
	});

	it('analyzes symbols with bounded concurrency and preserves input order', async () => {
		let activeCalls = 0;
		let maxActiveCalls = 0;
		const callOrder = [];
		process.env.EXPANDED_ANALYSIS_ALERT_CONCURRENCY = '2';

		tradingViewMcpService.analyzeSymbolIdentifier.mockImplementation(async ({ raw }) => {
			activeCalls++;
			maxActiveCalls = Math.max(maxActiveCalls, activeCalls);
			callOrder.push(`start:${raw}`);
			await new Promise((resolve) => setTimeout(resolve, raw.endsWith('NVDA') ? 10 : 1));
			activeCalls--;
			callOrder.push(`end:${raw}`);
			return {
				price_data: { current_price: 100 },
				technical_indicators: { rsi: 50 },
			};
		});

		const results = await analyzeSymbols({
			symbols: [
				{ raw: 'NASDAQ:NVDA', exchange: 'NASDAQ', symbol: 'NVDA' },
				{ raw: 'NASDAQ:AAPL', exchange: 'NASDAQ', symbol: 'AAPL' },
			],
			timeframe: '1D',
		});

		expect(maxActiveCalls).toBe(2);
		expect(callOrder).toEqual([
			'start:NASDAQ:NVDA',
			'start:NASDAQ:AAPL',
			'end:NASDAQ:AAPL',
			'end:NASDAQ:NVDA',
		]);
		expect(results.map((result) => result.symbol)).toEqual([
			'NASDAQ:NVDA',
			'NASDAQ:AAPL',
		]);
	});

	it('stops analysis and marks remaining symbols as timeout when deadline is aborted', async () => {
		process.env.EXPANDED_ANALYSIS_ALERT_CONCURRENCY = '1';
		const controller = new AbortController();
		tradingViewMcpService.analyzeSymbolIdentifier.mockImplementationOnce(async () => {
			controller.abort(new Error('Expanded analysis alert timeout after 60000ms'));
			throw new Error('Expanded analysis alert timeout after 60000ms');
		});

		const results = await analyzeSymbols({
			symbols: [
				{ raw: 'NASDAQ:NVDA', exchange: 'NASDAQ', symbol: 'NVDA' },
				{ raw: 'NASDAQ:AAPL', exchange: 'NASDAQ', symbol: 'AAPL' },
			],
			timeframe: '1D',
		}, { signal: controller.signal });

		expect(results).toEqual([
			expect.objectContaining({
				symbol: 'NASDAQ:NVDA',
				status: 'timeout',
			}),
			expect.objectContaining({
				symbol: 'NASDAQ:AAPL',
				status: 'timeout',
			}),
		]);
		expect(tradingViewMcpService.analyzeSymbolIdentifier).toHaveBeenCalledTimes(1);
	});

	it('invokes callMultiTimeframeAnalysis, appends it to report, and returns success when includeMultiTimeframe is true', async () => {
		tradingViewMcpService.analyzeSymbolIdentifier.mockResolvedValueOnce({
			symbol: 'NASDAQ:NVDA',
			price_data: { current_price: 219.51, change_percent: -1.8, volume: 70213090 },
			technical_indicators: { rsi: 57.8, sma20: 214.1, macd: 6.1, macd_signal: 7.2 },
		});

		tradingViewMcpService.callMultiTimeframeAnalysis.mockResolvedValueOnce({
			timeframes: {
				'1W': { bias: 'Bullish', rsi: { value: 58.2 } },
				'1D': { bias: 'Bearish', rsi: { value: 42.4 } },
			},
			alignment: { status: 'MIXED', confidence: 'Low' },
			recommendation: { action: 'HOLD' },
		});

		const res = await request(app)
			.post('/api/webhook/expanded-analysis-alert')
			.set('x-api-key', 'test-key')
			.send({ symbols: ['NASDAQ:NVDA'], timeframe: '1D', includeMultiTimeframe: true })
			.expect(200);

		expect(res.body.success).toBe(true);
		expect(res.body.alertText).toContain('Alineación Multi-TF:');
		expect(res.body.alertText).toContain('• *Semanal (1W):* Alcista (RSI 58.2)');
		expect(res.body.results[0]).toEqual(expect.objectContaining({
			symbol: 'NASDAQ:NVDA',
			status: 'analyzed',
			multiTimeframe: 'success',
		}));
		expect(tradingViewMcpService.callMultiTimeframeAnalysis).toHaveBeenCalledWith(expect.objectContaining({
			symbol: 'NVDA',
			exchange: 'NASDAQ',
		}));
	});

	it('fails open (returns base report) if callMultiTimeframeAnalysis fails when includeMultiTimeframe is true', async () => {
		tradingViewMcpService.analyzeSymbolIdentifier.mockResolvedValueOnce({
			symbol: 'NASDAQ:NVDA',
			price_data: { current_price: 219.51, change_percent: -1.8, volume: 70213090 },
			technical_indicators: { rsi: 57.8, sma20: 214.1, macd: 6.1, macd_signal: 7.2 },
		});

		tradingViewMcpService.callMultiTimeframeAnalysis.mockRejectedValueOnce(new Error('MCP Multi-TF error'));

		const res = await request(app)
			.post('/api/webhook/expanded-analysis-alert')
			.set('x-api-key', 'test-key')
			.send({ symbols: ['NASDAQ:NVDA'], timeframe: '1D', includeMultiTimeframe: true })
			.expect(200);

		expect(res.body.success).toBe(true);
		expect(res.body.alertText).not.toContain('Alineación Multi-TF:');
		expect(res.body.results[0]).toEqual(expect.objectContaining({
			symbol: 'NASDAQ:NVDA',
			status: 'analyzed',
		}));
		expect(res.body.results[0].multiTimeframe).toBeUndefined();
	});

	it('does not invoke callMultiTimeframeAnalysis if includeMultiTimeframe is omitted or false', async () => {
		tradingViewMcpService.analyzeSymbolIdentifier.mockResolvedValueOnce({
			symbol: 'NASDAQ:NVDA',
			price_data: { current_price: 219.51, change_percent: -1.8, volume: 70213090 },
			technical_indicators: { rsi: 57.8, sma20: 214.1, macd: 6.1, macd_signal: 7.2 },
		});

		const res = await request(app)
			.post('/api/webhook/expanded-analysis-alert')
			.set('x-api-key', 'test-key')
			.send({ symbols: ['NASDAQ:NVDA'], timeframe: '1D', includeMultiTimeframe: false })
			.expect(200);

		expect(res.body.success).toBe(true);
		expect(tradingViewMcpService.callMultiTimeframeAnalysis).not.toHaveBeenCalled();
	});

	it('generates a combined analysis report, sends it, and returns delivery results when analysisMode is combined', async () => {
		tradingViewMcpService.analyzeSymbolIdentifier.mockResolvedValueOnce({
			technical: {
				price_data: {
					current_price: 68450.2,
					change_percent: 1.2,
					volume: 70213090,
				},
				technical_indicators: {
					rsi: 55.4,
					sma20: 67000.0,
					macd: 6.1,
					macd_signal: 7.2,
					atr: 120.5,
				},
			},
			sentiment: {
				sentiment_label: 'Bullish',
				sentiment_score: 0.45,
				posts_analyzed: 12,
			},
			confluence: {
				recommendation: 'STRONG BUY',
				confidence: 'high',
				signals_agree: true,
			},
			news: {
				latest: [
					{ title: 'Bitcoin surges past 68k', url: 'https://coindesk.com/btc', source: 'CoinDesk' },
				],
			},
		});

		const res = await request(app)
			.post('/api/webhook/expanded-analysis-alert')
			.set('x-api-key', 'test-key')
			.send({ symbols: ['BINANCE:BTCUSDT'], timeframe: '1D', analysisMode: 'combined' })
			.expect(200);

		expect(res.body.success).toBe(true);
		expect(res.body.alertText).toContain('BTCUSDT $68,450.20 (+1.2%) | RSI 55.4');
		expect(res.body.alertText).toContain('- *Sentimiento Reddit:* 🐂 Alcista (Score: 0.45, 12 posts)');
		expect(res.body.alertText).toContain('- *Confluencia:* 🟢 STRONG BUY · Señales Alineadas ✅ (Confianza: high)');
		expect(res.body.alertText).toContain('- *Últimas Noticias:*');
		expect(res.body.alertText).toContain('  • Bitcoin surges past 68k (CoinDesk)');
		expect(res.body.results[0]).toEqual(expect.objectContaining({
			symbol: 'BINANCE:BTCUSDT',
			status: 'analyzed',
			price: 68450.2,
			rsi: 55.4,
		}));
		expect(tradingViewMcpService.analyzeSymbolIdentifier).toHaveBeenCalledWith(expect.objectContaining({
			raw: 'BINANCE:BTCUSDT',
			exchange: 'BINANCE',
			symbol: 'BTCUSDT',
			timeframe: '1D',
			analysisMode: 'combined',
		}));
	});

	it('supports dryRun query parameter and returns processingTimeMs without delivery', async () => {
		tradingViewMcpService.analyzeSymbolIdentifier.mockResolvedValueOnce({
			symbol: 'NASDAQ:NVDA',
			price_data: {
				current_price: 219.51,
				change_percent: -1.8,
				volume: 70213090,
			},
			technical_indicators: {
				rsi: 57.8,
				sma20: 214.1,
				macd: 6.1,
				macd_signal: 7.2,
				atr: 7.69,
			},
		});

		const res = await request(app)
			.post('/api/webhook/expanded-analysis-alert?dryRun=true')
			.set('x-api-key', 'test-key')
			.send({ symbols: ['NASDAQ:NVDA'], timeframe: '1D' })
			.expect(200);

		expect(res.body.success).toBe(true);
		expect(res.body.dryRun).toBe(true);
		expect(res.body.processingTimeMs).toBeGreaterThanOrEqual(0);
		expect(Number.isInteger(res.body.processingTimeMs)).toBe(true);
		// CB-219: the legacy field must be gone, not merely shadowed.
		expect(res.body).not.toHaveProperty('totalDurationMs');
		expect(res.body).not.toHaveProperty('totalDurationMs');
		expect(mockTelegramSendMessage).not.toHaveBeenCalled();
	});

	it('ignores evidence-empty confluence when deriving item side for signal outcome recording', async () => {
		tradingViewMcpService.analyzeSymbolIdentifier.mockResolvedValueOnce({
			symbol: 'NASDAQ:NVDA',
			price_data: {
				current_price: 219.51,
				change_percent: 1.5,
				volume: 70213090,
			},
			technical_indicators: {
				rsi: 57.8,
				sma20: 214.1,
				macd: 6.1,
				macd_signal: 7.2,
				atr: 7.69,
			},
			confluence: {
				recommendation: 'STRONG_SELL',
				confidence: 'HIGH',
			},
			news: { count: 0 },
		});

		const res = await request(app)
			.post('/api/webhook/expanded-analysis-alert')
			.set('x-api-key', 'test-key')
			.send({ symbols: ['NASDAQ:NVDA'], timeframe: '1D' })
			.expect(200);

		expect(res.body.success).toBe(true);
		expect(signalOutcomeService.recordSignal).toHaveBeenCalledWith(
			expect.objectContaining({
				symbol: 'NVDA',
				side: 'BUY',
			}),
		);
	});
});
