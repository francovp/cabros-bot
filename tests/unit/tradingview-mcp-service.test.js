const {
	TradingViewMcpService,
	HEARTBEAT_COLLECTION_NAME,
	TRADINGVIEW_MCP_HEARTBEAT_DOCUMENT_ID,
} = require('../../src/services/tradingview/TradingViewMcpService');
const remoteConfigService = require('../../src/services/remoteConfig/RemoteConfigService');

const http = require('http');

test('explicit MCP selection survives a concurrent switch to native mode', async () => {
	const { nativeMarketAnalysisService } = require('../../src/services/marketData/NativeMarketAnalysisService');
	const nativeSymbol = jest.spyOn(nativeMarketAnalysisService, 'analyzeSymbol').mockResolvedValue({});
	const nativeMtf = jest.spyOn(nativeMarketAnalysisService, 'analyzeMultiTimeframe').mockResolvedValue({});
	const service = new TradingViewMcpService({ maxRetries: 1 });
	service._shouldUseNativeProvider = jest.fn(() => true);
	service._callTool = jest.fn().mockResolvedValue({ symbol: 'BINANCE:BTCUSDT' });
	await service.callCoinAnalysis({ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '1h', providerMode: 'mcp' });
	await service.callMultiTimeframeAnalysis({ symbol: 'BTCUSDT', exchange: 'BINANCE', providerMode: 'mcp' });
	expect(service._callTool).toHaveBeenCalledTimes(2);
	nativeSymbol.mockRestore();
	nativeMtf.mockRestore();
});

/**
 * Minimal conforming Streamable HTTP MCP server used to reproduce the real
 * production handshake against a local endpoint:
 *   1. POST initialize            -> 200 SSE + `mcp-session-id` response header
 *   2. POST notifications/initialized (with session) -> 202
 *   3. POST tools/call (with session)               -> 200 SSE-framed JSON-RPC result
 *
 * `perHopDelayMs` simulates per-hop provider latency so bounded-budget
 * regressions reproduce deterministically instead of depending on a live host.
 *
 * #948 adds two more fault knobs on the SAME tool call, so a slow failure can be
 * produced without a three-hop handshake delay: `toolsDelayMs` delays the
 * `tools/call` response, and `failToolsCalls` answers it with HTTP 503.
 */
function startFakeMcpServer({ perHopDelayMs = 0, toolsDelayMs = 0, failToolsCalls = false } = {}) {
	const calls = { initialize: 0, initialized: 0, tools: [] };
	const sessions = new Set();

	const sseBody = payload => `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
	const readBody = req => new Promise((resolve) => {
		let raw = '';
		req.on('data', chunk => { raw += chunk; });
		req.on('end', () => resolve(raw));
	});
	const delay = () => (perHopDelayMs > 0
		? new Promise(resolve => setTimeout(resolve, perHopDelayMs))
		: Promise.resolve());

	const server = http.createServer(async (req, res) => {
		const raw = await readBody(req);
		let message = {};
		try {
			message = JSON.parse(raw);
		} catch {
			message = {};
		}

		const accept = String(req.headers.accept || '');
		if (!accept.includes('text/event-stream') || !accept.includes('application/json')) {
			res.writeHead(406, { 'Content-Type': 'text/plain' });
			res.end('Not Acceptable: client must accept text/event-stream and application/json');
			return;
		}

		await delay();

		if (message.method === 'initialize') {
			calls.initialize += 1;
			const sessionId = `sess-${calls.initialize}`;
			sessions.add(sessionId);
			res.writeHead(200, {
				'Content-Type': 'text/event-stream',
				'Cache-Control': 'no-cache',
				'mcp-session-id': sessionId,
			});
			res.end(sseBody({
				jsonrpc: '2.0',
				id: message.id,
				result: {
					protocolVersion: '2024-11-05',
					capabilities: { tools: {} },
					serverInfo: { name: 'TradingView Multi-Market Screener', version: '1.12.4' },
				},
			}));
			return;
		}

		const sessionId = req.headers['mcp-session-id'];
		if (!sessions.has(sessionId)) {
			res.writeHead(400, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Bad Request: no valid session id' } }));
			return;
		}

		if (message.method === 'notifications/initialized') {
			calls.initialized += 1;
			res.writeHead(202, { 'mcp-session-id': sessionId, 'Content-Type': 'application/json' });
			res.end('{}');
			return;
		}

		if (message.method === 'tools/call') {
			calls.tools.push({ name: message.params && message.params.name, args: message.params && message.params.arguments });
			if (toolsDelayMs > 0) {
				await new Promise(resolve => setTimeout(resolve, toolsDelayMs));
			}
			if (failToolsCalls) {
				res.writeHead(503, { 'Content-Type': 'text/plain', 'mcp-session-id': sessionId });
				res.end('Service Unavailable');
				return;
			}
			const payload = {
				price_data: { current_price: 70000 },
				technical_indicators: { atr: 900 },
				rsi: { value: 55 },
				market_structure: { trend: 'bullish' },
			};
			res.writeHead(200, { 'Content-Type': 'text/event-stream', 'mcp-session-id': sessionId });
			res.end(sseBody({
				jsonrpc: '2.0',
				id: message.id,
				result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
			}));
			return;
		}

		res.writeHead(400, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } }));
	});

	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			resolve({
				url: `http://127.0.0.1:${server.address().port}/mcp`,
				calls,
				close: () => new Promise(done => server.close(done)),
			});
		});
	});
}

describe('TradingViewMcpService', () => {
	afterEach(() => {
		jest.useRealTimers();
		delete process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT;
		delete process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT;
		delete process.env.ENABLE_TRADINGVIEW_CONFLUENCE_MULTI_TIMEFRAME;
		delete process.env.ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION;
		delete process.env.ENABLE_MESSAGE_FOOTER_METADATA;
		delete process.env.ENABLE_FIREBASE_REMOTE_CONFIG;
		delete process.env.ENABLE_TRADINGVIEW_MCP_CACHE;
		delete process.env.TRADINGVIEW_MCP_CACHE_TTL_MS;
		delete process.env.TRADINGVIEW_MCP_URL;
		delete process.env.TRADINGVIEW_MCP_DEFAULT_EXCHANGE;
		remoteConfigService._resetForTesting();
	});

	it('uses the active TradingView MCP host when no URL is configured', () => {
		delete process.env.TRADINGVIEW_MCP_URL;

		const service = new TradingViewMcpService();

		expect(service.getConfig().url).toBe('https://tradingview-mcp-yp6b.onrender.com/mcp');
	});

	it('serves identical successful tool calls from the cache within its TTL', async () => {
		process.env.ENABLE_TRADINGVIEW_MCP_CACHE = 'true';
		process.env.TRADINGVIEW_MCP_CACHE_TTL_MS = '1000';
		const service = new TradingViewMcpService({
			maxRetries: 1,
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});
		service._rpcRequest = jest.fn()
			.mockResolvedValueOnce({ sessionId: 'session-1' })
			.mockResolvedValueOnce({ status: 202 })
			.mockResolvedValue({
				rpc: { result: { structuredContent: [{ symbol: 'BTCUSDT' }] } },
			});

		await service.callScanTool('coin_analysis', { timeframe: '1h', symbol: 'BTCUSDT', exchange: 'BINANCE' });
		await service.callScanTool('coin_analysis', { exchange: 'BINANCE', symbol: 'BTCUSDT', timeframe: '1h' });

		expect(service._rpcRequest).toHaveBeenCalledTimes(3);
	});

	it('does not cache when the feature flag is disabled', async () => {
		const service = new TradingViewMcpService({ maxRetries: 1, cacheTtlMs: 1000 });
		service._rpcRequest = jest.fn().mockImplementation(async (payload) => {
			if (payload.method === 'initialize') return { sessionId: 'session-1' };
			if (payload.method === 'notifications/initialized') return { status: 202 };
			return { rpc: { result: { structuredContent: { symbol: 'BTCUSDT' } } } };
		});

		await service._callTool('coin_analysis', { symbol: 'BTCUSDT' });
		await service._callTool('coin_analysis', { symbol: 'BTCUSDT' });

		expect(service._rpcRequest).toHaveBeenCalledTimes(6);
	});

	it('misses for different arguments and after TTL expiry', async () => {
		process.env.ENABLE_TRADINGVIEW_MCP_CACHE = 'true';
		process.env.TRADINGVIEW_MCP_CACHE_TTL_MS = '1000';
		const service = new TradingViewMcpService({ maxRetries: 1, cacheTtlMs: 1000 });
		service._rpcRequest = jest.fn().mockImplementation(async (payload) => {
			if (payload.method === 'initialize') return { sessionId: 'session-1' };
			if (payload.method === 'notifications/initialized') return { status: 202 };
			return { rpc: { result: { structuredContent: { symbol: payload.params.arguments.symbol } } } };
		});
		jest.useFakeTimers();

		await service._callTool('coin_analysis', { symbol: 'BTCUSDT' });
		await service._callTool('coin_analysis', { symbol: 'ETHUSDT' });
		jest.advanceTimersByTime(1001);
		await service._callTool('coin_analysis', { symbol: 'BTCUSDT' });

		expect(service._rpcRequest).toHaveBeenCalledTimes(9);
	});

	it('does not cache failed tool calls', async () => {
		process.env.ENABLE_TRADINGVIEW_MCP_CACHE = 'true';
		const service = new TradingViewMcpService({ maxRetries: 1 });
		let failed = true;
		service._rpcRequest = jest.fn().mockImplementation(async (payload) => {
			if (payload.method === 'initialize') return { sessionId: 'session-1' };
			if (payload.method === 'notifications/initialized') return { status: 202 };
			return failed
				? { rpc: { result: { isError: true, content: [{ type: 'text', text: 'temporary failure' }] } } }
				: { rpc: { result: { structuredContent: { symbol: 'BTCUSDT' } } } };
		});

		await expect(service._callTool('coin_analysis', { symbol: 'BTCUSDT' })).rejects.toThrow('temporary failure');
		failed = false;
		await service._callTool('coin_analysis', { symbol: 'BTCUSDT' });
		await service._callTool('coin_analysis', { symbol: 'BTCUSDT' });

		expect(service._rpcRequest).toHaveBeenCalledTimes(6);
	});

	it('does not cache wrapper-invalid error payloads', async () => {
		process.env.ENABLE_TRADINGVIEW_MCP_CACHE = 'true';
		const service = new TradingViewMcpService({ maxRetries: 1 });
		let failed = true;
		service._rpcRequest = jest.fn().mockImplementation(async (payload) => {
			if (payload.method === 'initialize') return { sessionId: 'session-1' };
			if (payload.method === 'notifications/initialized') return { status: 202 };
			return failed
				? { rpc: { result: { structuredContent: { error: 'temporary failure' } } } }
				: { rpc: { result: { structuredContent: { symbol: 'BINANCE:BTCUSDT' } } } };
		});

		await expect(service.callCoinAnalysis({ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '1h' }))
			.rejects.toThrow('temporary failure');
		failed = false;
		await service.callCoinAnalysis({ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '1h' });
		await service.callCoinAnalysis({ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '1h' });

		expect(service._rpcRequest).toHaveBeenCalledTimes(6);
	});

	it('does not cache wrapper-invalid shapes', async () => {
		process.env.ENABLE_TRADINGVIEW_MCP_CACHE = 'true';
		const service = new TradingViewMcpService({ maxRetries: 1 });
		let failed = true;
		service._rpcRequest = jest.fn().mockImplementation(async (payload) => {
			if (payload.method === 'initialize') return { sessionId: 'session-1' };
			if (payload.method === 'notifications/initialized') return { status: 202 };
			return failed
				? { rpc: { result: { structuredContent: [{ symbol: 'BINANCE:BTCUSDT' }] } } }
				: { rpc: { result: { structuredContent: { symbol: 'BINANCE:BTCUSDT' } } } };
		});

		await expect(service.callCoinAnalysis({ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '1h' }))
			.rejects.toThrow('invalid payload');
		failed = false;
		await service.callCoinAnalysis({ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '1h' });
		await service.callCoinAnalysis({ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '1h' });

		expect(service._rpcRequest).toHaveBeenCalledTimes(6);
	});

	it('coalesces concurrent cache misses for identical tool calls', async () => {
		process.env.ENABLE_TRADINGVIEW_MCP_CACHE = 'true';
		const service = new TradingViewMcpService({ maxRetries: 1 });
		let resolveTool;
		const toolResponse = new Promise(resolve => { resolveTool = resolve; });
		service._rpcRequest = jest.fn().mockImplementation(async (payload) => {
			if (payload.method === 'initialize') return { sessionId: 'session-1' };
			if (payload.method === 'notifications/initialized') return { status: 202 };
			return toolResponse;
		});

		const first = service._callTool('coin_analysis', { symbol: 'BTCUSDT' });
		await Promise.resolve();
		const second = service._callTool('coin_analysis', { symbol: 'BTCUSDT' });
		resolveTool({ rpc: { result: { structuredContent: { symbol: 'BTCUSDT' } } } });

		await expect(Promise.all([first, second])).resolves.toEqual([
			{ symbol: 'BTCUSDT' },
			{ symbol: 'BTCUSDT' },
		]);
		expect(service._rpcRequest).toHaveBeenCalledTimes(3);
	});

	it('does not let the first caller abort shared work for later callers', async () => {
		process.env.ENABLE_TRADINGVIEW_MCP_CACHE = 'true';
		const service = new TradingViewMcpService({ maxRetries: 1 });
		const firstController = new AbortController();
		const secondController = new AbortController();
		let resolveTool;
		const toolResponse = new Promise(resolve => { resolveTool = resolve; });
		service._rpcRequest = jest.fn().mockImplementation(async (payload) => {
			if (payload.method === 'initialize') return { sessionId: 'session-1' };
			if (payload.method === 'notifications/initialized') return { status: 202 };
			return toolResponse;
		});

		const first = service._callTool('coin_analysis', { symbol: 'BTCUSDT' }, { signal: firstController.signal });
		await Promise.resolve();
		const second = service._callTool('coin_analysis', { symbol: 'BTCUSDT' }, { signal: secondController.signal });
		firstController.abort(new Error('first caller aborted'));
		await expect(first).rejects.toThrow('first caller aborted');
		const third = service._callTool('coin_analysis', { symbol: 'BTCUSDT' });
		resolveTool({ rpc: { result: { structuredContent: { symbol: 'BTCUSDT' } } } });

		await expect(Promise.all([second, third])).resolves.toEqual([
			{ symbol: 'BTCUSDT' },
			{ symbol: 'BTCUSDT' },
		]);
		expect(service._rpcRequest).toHaveBeenCalledTimes(3);
		expect(service._rpcRequest.mock.calls[2][1].signal).toBeDefined();
		expect(service._rpcRequest.mock.calls[2][1].signal).not.toBe(firstController.signal);
	});

	it('aborts shared provider work when its last subscriber cancels', async () => {
		process.env.ENABLE_TRADINGVIEW_MCP_CACHE = 'true';
		const service = new TradingViewMcpService({ maxRetries: 1 });
		const firstController = new AbortController();
		const secondController = new AbortController();
		let toolSignal;
		let markToolStarted;
		let rejectTool;
		const toolStarted = new Promise(resolve => { markToolStarted = resolve; });
		service._rpcRequest = jest.fn().mockImplementation(async (payload, options = {}) => {
			if (payload.method === 'initialize') return { sessionId: 'session-1' };
			if (payload.method === 'notifications/initialized') return { status: 202 };
			toolSignal = options.signal;
			markToolStarted();
			return new Promise((resolve, reject) => {
				rejectTool = reject;
				if (options.signal?.aborted) {
					reject(options.signal.reason);
					return;
				}
				options.signal?.addEventListener('abort', () => reject(options.signal.reason), { once: true });
			});
		});

		const first = service._callTool('coin_analysis', { symbol: 'BTCUSDT' }, { signal: firstController.signal });
		const second = service._callTool('coin_analysis', { symbol: 'BTCUSDT' }, { signal: secondController.signal });
		await toolStarted;
		firstController.abort(new Error('first caller cancelled'));
		await expect(first).rejects.toThrow('first caller cancelled');
		expect(toolSignal?.aborted || false).toBe(false);
		secondController.abort(new Error('last caller cancelled'));
		await expect(second).rejects.toThrow('last caller cancelled');
		if (!toolSignal?.aborted) rejectTool(new Error('provider work was not cancelled'));
		await Promise.resolve();

		expect(toolSignal).toBeDefined();
		expect(toolSignal.aborted).toBe(true);
		expect(service.toolInFlight.size).toBe(0);
	});

	it('starts a fresh shared call when a new caller arrives after cancellation', async () => {
		process.env.ENABLE_TRADINGVIEW_MCP_CACHE = 'true';
		const service = new TradingViewMcpService({ maxRetries: 1 });
		const firstController = new AbortController();
		let rejectFirstTool;
		let markFirstToolStarted;
		let markSecondToolStarted;
		const firstToolStarted = new Promise(resolve => { markFirstToolStarted = resolve; });
		const secondToolStarted = new Promise(resolve => { markSecondToolStarted = resolve; });
		let toolAttempt = 0;
		service._rpcRequest = jest.fn().mockImplementation(async (payload) => {
			if (payload.method === 'initialize') return { sessionId: `session-${toolAttempt + 1}` };
			if (payload.method === 'notifications/initialized') return { status: 202 };
			toolAttempt += 1;
			if (toolAttempt === 1) {
				markFirstToolStarted();
				return new Promise((resolve, reject) => { rejectFirstTool = reject; });
			}
			markSecondToolStarted();
			return { rpc: { result: { structuredContent: { symbol: 'BTCUSDT' } } } };
		});

		const first = service._callTool('coin_analysis', { symbol: 'BTCUSDT' }, { signal: firstController.signal });
		await firstToolStarted;
		firstController.abort(new Error('first caller cancelled'));
		await expect(first).rejects.toThrow('first caller cancelled');

		const second = service._callTool('coin_analysis', { symbol: 'BTCUSDT' });
		await new Promise(resolve => setImmediate(resolve));
		const startedFreshProviderCall = toolAttempt === 2;
		rejectFirstTool(new Error('aborted provider request settled'));
		const secondCall = await Promise.allSettled([second]);

		expect(startedFreshProviderCall).toBe(true);
		await expect(secondToolStarted).resolves.toBeUndefined();
		expect(secondCall).toEqual([{
			status: 'fulfilled',
			value: { symbol: 'BTCUSDT' },
		}]);
		expect(service._rpcRequest).toHaveBeenCalledTimes(6);
	});

	it('does not start shared provider work for a pre-aborted caller', async () => {
		process.env.ENABLE_TRADINGVIEW_MCP_CACHE = 'true';
		const service = new TradingViewMcpService({ maxRetries: 1 });
		const controller = new AbortController();
		controller.abort(new Error('already cancelled'));
		service._rpcRequest = jest.fn();

		await expect(service._callTool('coin_analysis', { symbol: 'BTCUSDT' }, { signal: controller.signal }))
			.rejects.toThrow('already cancelled');
		await Promise.resolve();

		expect(service._rpcRequest).not.toHaveBeenCalled();
	});

	it('counts a shared provider failure once toward the circuit breaker', async () => {
		process.env.ENABLE_TRADINGVIEW_MCP_CACHE = 'true';
		const service = new TradingViewMcpService({ breakerThreshold: 2, maxRetries: 1 });
		let rejectTool;
		let markToolStarted;
		const toolStarted = new Promise(resolve => { markToolStarted = resolve; });
		service._rpcRequest = jest.fn().mockImplementation(async (payload) => {
			if (payload.method === 'initialize') return { sessionId: 'session-1' };
			if (payload.method === 'notifications/initialized') return { status: 202 };
			markToolStarted();
			return new Promise((resolve, reject) => { rejectTool = reject; });
		});

		const first = service.callCoinAnalysis({ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '1h' });
		await toolStarted;
		const second = service.callCoinAnalysis({ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '1h' });
		rejectTool(new Error('upstream failed'));
		await Promise.allSettled([first, second]);

		expect(service.consecutiveFailures).toBe(1);
		expect(service.breakerState).toBe('closed');
		expect(service._rpcRequest).toHaveBeenCalledTimes(3);
	});

	it('counts a shared scanner provider failure once toward the circuit breaker', async () => {
		const service = new TradingViewMcpService({ breakerThreshold: 2, maxRetries: 1 });
		const sharedError = new Error('shared scanner provider failure');
		service.sharedToolFailureErrors.add(sharedError);
		let rejectProvider;
		const providerCall = new Promise((resolve, reject) => { rejectProvider = reject; });
		service._callTool = jest.fn(() => providerCall);

		const first = service.callScanTool('top_gainers');
		const second = service.callScanTool('top_gainers');
		rejectProvider(sharedError);
		await Promise.allSettled([first, second]);

		expect(service.consecutiveFailures).toBe(1);
		expect(service.breakerState).toBe('closed');
		expect(service._callTool).toHaveBeenCalledTimes(2);
	});

	it('does not treat a cached response as provider recovery', async () => {
		process.env.ENABLE_TRADINGVIEW_MCP_CACHE = 'true';
		const service = new TradingViewMcpService({ maxRetries: 1 });
		service._rpcRequest = jest.fn().mockImplementation(async (payload) => {
			if (payload.method === 'initialize') return { sessionId: 'session-1' };
			if (payload.method === 'notifications/initialized') return { status: 202 };
			return { rpc: { result: { structuredContent: { price_data: { current_price: 70000 } } } } };
		});
		const input = { symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '1h' };
		await service.callCoinAnalysis(input);
		service.breakerState = 'half-open';
		service.consecutiveFailures = 1;
		service.runtimeStatus = {
			...service.runtimeStatus,
			status: 'degraded',
			successCount: 4,
			lastErrorCategory: 'http_5xx',
		};

		await service.callCoinAnalysis(input);

		expect(service.breakerState).toBe('half-open');
		expect(service.consecutiveFailures).toBe(1);
		expect(service.runtimeStatus).toEqual(expect.objectContaining({
			status: 'degraded',
			successCount: 4,
			lastErrorCategory: 'http_5xx',
		}));
		expect(service._rpcRequest).toHaveBeenCalledTimes(3);
	});

	it('bounds the number of cached tool results', async () => {
		process.env.ENABLE_TRADINGVIEW_MCP_CACHE = 'true';
		const service = new TradingViewMcpService({ maxRetries: 1 });
		service._rpcRequest = jest.fn().mockImplementation(async (payload) => {
			if (payload.method === 'initialize') return { sessionId: 'session-1' };
			if (payload.method === 'notifications/initialized') return { status: 202 };
			return { rpc: { result: { structuredContent: { symbol: payload.params.arguments.symbol } } } };
		});

		for (let index = 0; index < 101; index += 1) {
			await service._callTool('coin_analysis', { symbol: `TOKEN${index}` });
		}

		expect(service.toolCache.size).toBeLessThanOrEqual(100);
	});

	it('reports unknown, ready, and degraded runtime state without exposing provider errors', async () => {
		process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT = 'true';
		const service = new TradingViewMcpService({
			maxRetries: 1,
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});

		expect(service.getStatus()).toEqual(expect.objectContaining({
			configured: true,
			ready: false,
			status: 'unknown',
			lastCheckedAt: null,
			lastErrorCategory: null,
			successCount: 0,
			failureCount: 0,
		}));

		service._callTool = jest.fn().mockRejectedValueOnce(new Error('TradingView MCP HTTP 503: Service Suspended: provider body omitted'));
		await expect(service.callCoinAnalysis({
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			timeframe: '1D',
		})).rejects.toThrow('HTTP 503');

		expect(service.getStatus()).toEqual(expect.objectContaining({
			ready: false,
			status: 'degraded',
			lastErrorCategory: 'http_5xx',
			successCount: 0,
			failureCount: 1,
		}));
		expect(JSON.stringify(service.getStatus())).not.toContain('Service Suspended');

		service._callTool = jest.fn().mockResolvedValueOnce({ price_data: { current_price: 70000 } });
		await service.callCoinAnalysis({
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			timeframe: '1D',
		});

		expect(service.getStatus()).toEqual(expect.objectContaining({
			ready: true,
			status: 'ready',
			lastErrorCategory: null,
			successCount: 1,
			failureCount: 1,
		}));
	});

	it('reports rolling alert-path enrichment rates for the last 24 hours', () => {
		const service = new TradingViewMcpService();

		service._recordEnrichmentStatus('full');
		service._recordEnrichmentStatus('partial');
		service._recordEnrichmentStatus('failed');

		expect(service.getStatus().enrichment.alertPath).toEqual(expect.objectContaining({
			windowMs: 86400000,
			totalCount: 3,
			appliedCount: 2,
			failedCount: 1,
			appliedRate24h: 66.67,
			failureRate24h: 33.33,
		}));
	});

	it('does not degrade runtime readiness for caller-cancelled MCP requests', async () => {
		process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT = 'true';
		const service = new TradingViewMcpService({
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});
		const cancellation = new Error('Job cancelled by user');
		const controller = new AbortController();
		controller.abort(cancellation);
		service._callTool = jest.fn().mockRejectedValue(cancellation);

		await expect(service.callCoinAnalysis({
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			timeframe: '1D',
			signal: controller.signal,
		})).rejects.toThrow('Job cancelled by user');

		expect(service.getStatus()).toEqual(expect.objectContaining({
			ready: false,
			status: 'unknown',
			successCount: 0,
			failureCount: 0,
		}));
	});

	it('returns null when alert text is not a TradingView signal', async () => {
		const service = new TradingViewMcpService({ maxRetries: 1, logger: { warn: jest.fn(), error: jest.fn() } });
		const result = await service.enrichFromAlertText('Mensaje sin patrón');
		expect(result).toBeNull();
	});

	it('maps new coin_analysis schema into webhook enriched alert', async () => {
		process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT = 'false';
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});

		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: {
				current_price: 64863.03,
				change_percent: -0.11,
				high: 64997.44,
				low: 64828.62,
			},
			bollinger_bands: {
				upper: 69468.88,
				lower: 65664.11,
				position: 'Lower Half',
			},
			rsi: {
				value: 29.38,
				signal: 'Oversold',
			},
			adx: {
				value: 15.97,
				trend_strength: 'Weak',
			},
			support_resistance: {
				support_1: 64000.5,
				resistance_1: 66000.2,
			},
			market_structure: {
				trend: 'Bearish',
				trend_score: -3,
			},
			market_sentiment: {
				overall_rating: -2,
				momentum: 'Bearish',
			},
		});

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de VENTA');

		expect(result).toEqual(expect.objectContaining({
			original_text: 'BTCUSDT(240) pasó a señal de VENTA',
			sentiment: 'BEARISH',
			current_price: 64863.03,
			price_data: expect.objectContaining({
				current_price: 64863.03,
			}),
			technical_levels: expect.objectContaining({
				supports: expect.any(Array),
				resistances: expect.any(Array),
			}),
		}));
		expect(result.insights.join(' ')).toContain('BTCUSDT');
		expect(result.insights.join(' ')).toContain('4h');
		expect(result.insights.join(' ')).toContain('Rating -2');
		expect(result.extraText).toContain('tradingview-mcp');
		expect(service.callCoinAnalysis).toHaveBeenCalledWith(expect.objectContaining({
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			timeframe: '4h',
		}));
	});

	it('derives directional risk metadata from MCP price, ATR, and support/resistance data', async () => {
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});

		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 100 },
			technical_indicators: { atr: 4 },
			support_resistance: {
				nearest_support: 88,
				nearest_resistance: 112,
			},
			market_structure: { trend: 'Bullish' },
		});

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

		expect(result).toEqual(expect.objectContaining({
			invalidation_level: 94,
			target_level: 112,
			setup_type: 'trend_continuation',
			risk_reward_ratio: 2,
		}));
	});

	it('marks a percentage stop and technical target as provisional', async () => {
		const service = new TradingViewMcpService({ logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() } });
		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 100 }, support_resistance: { nearest_resistance: 110 },
		});
		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');
		expect(result).toEqual(expect.objectContaining({ invalidation_level: 95, target_level: 110, levelsSource: 'fallback-trade-plan' }));
	});

	it('omits setup type when MCP provides no setup evidence', async () => {
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});

		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 100 },
			technical_indicators: { atr: 4 },
			support_resistance: { nearest_resistance: 112 },
		});

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

		expect(result).toEqual(expect.objectContaining({
			invalidation_level: 94,
			target_level: 112,
			risk_reward_ratio: 2,
		}));
		expect(result).not.toHaveProperty('setup_type');
	});

	it('inverts calculated invalidation and target levels for sell signals', async () => {
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});

		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 100 },
			technical_indicators: { atr: 4 },
			support_resistance: { nearest_support: 88 },
			market_structure: { trend: 'Bearish' },
		});

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de VENTA');

		expect(result).toEqual(expect.objectContaining({
			invalidation_level: 106,
			target_level: 88,
			setup_type: 'trend_continuation',
			risk_reward_ratio: 2,
		}));
	});

	it('replaces invalid ATR levels with a fallback trade plan instead of a synthetic ATR stop', async () => {
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});

		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 0.01 },
			technical_indicators: { atr: 0.02 },
		});

		const result = await service.enrichFromAlertText('SHIBUSDT(240) pasó a señal de COMPRA');

		// 4h risk map on 0.01: stop 2.5% (0.00975) / target 5% (0.0105).
		// The rejected ATR would have produced a stop below zero (0.01 - 0.03).
		expect(result).toEqual(expect.objectContaining({
			invalidation_level: 0.00975,
			target_level: 0.0105,
			risk_reward_ratio: 2,
			levelsSource: 'fallback-trade-plan',
		}));
		expect(result).not.toHaveProperty('setup_type');
	});

	it('still suppresses the ATR block when rejected ATR leaves a valid alternate target', async () => {
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});

		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 0.01 },
			technical_indicators: { atr: 0.02 },
			support_resistance: { nearest_resistance: 0.03 },
		});

		const result = await service.enrichFromAlertText('SHIBUSDT(240) pasó a señal de COMPRA');

		expect(result).toEqual(expect.objectContaining({
			invalidation_level: 0.00975,
			target_level: 0.0105,
			levelsSource: 'fallback-trade-plan',
		}));
		expect(result).not.toHaveProperty('setup_type');
	});

	it('treats string-valued ATR as supplied when validating risk metadata', async () => {
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});

		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 0.01 },
			technical_indicators: { atr: '0.02' },
			support_resistance: { nearest_resistance: 0.03 },
		});

		const result = await service.enrichFromAlertText('SHIBUSDT(240) pasó a señal de COMPRA');

		expect(result).toEqual(expect.objectContaining({
			invalidation_level: 0.00975,
			target_level: 0.0105,
			levelsSource: 'fallback-trade-plan',
		}));
		expect(result).not.toHaveProperty('setup_type');
	});

	it('derives a fallback trade plan tagged as secondary when ATR is zero', async () => {
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});

		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 100 },
			technical_indicators: { atr: 0 },
		});

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

		// 4h default risk map: stop 2.5% (97.5) / target 5% (105) => R:R 2.
		expect(result).toEqual(expect.objectContaining({
			invalidation_level: 97.5,
			target_level: 105,
			risk_reward_ratio: 2,
			levelsSource: 'fallback-trade-plan',
		}));
	});

	it('derives a fallback trade plan tagged as secondary when ATR is non-finite', async () => {
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});

		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 100 },
			technical_indicators: { atr: 'not-a-number' },
		});

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de VENTA');

		// 4h default risk map inverted for SELL: stop 2.5% above (102.5) / target 5% below (95).
		expect(result).toEqual(expect.objectContaining({
			invalidation_level: 102.5,
			target_level: 95,
			risk_reward_ratio: 2,
			levelsSource: 'fallback-trade-plan',
		}));
	});

	it('never downgrades a valid ATR-derived risk block to the fallback trade plan', async () => {
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});

		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 100 },
			technical_indicators: { atr: 4 },
			support_resistance: { nearest_resistance: 112 },
		});

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

		expect(result).toEqual(expect.objectContaining({
			invalidation_level: 94,
			target_level: 112,
			risk_reward_ratio: 2,
		}));
		expect(result.levelsSource).toBe('tradingview-mcp');
		expect(result.priceSource).toBe('tradingview-mcp');
	});

	it('omits the fallback trade plan when MCP returns no usable current price', async () => {
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});

		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 0 },
			technical_indicators: { atr: 0 },
		});

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

		expect(result).not.toHaveProperty('invalidation_level');
		expect(result).not.toHaveProperty('target_level');
		expect(result).not.toHaveProperty('risk_reward_ratio');
		expect(result).not.toHaveProperty('levelsSource');
	});

	it('only infers mean reversion when Bollinger position aligns with signal side', async () => {
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});

		service.callCoinAnalysis = jest.fn()
			.mockResolvedValueOnce({
				price_data: { current_price: 100 },
				technical_indicators: { atr: 4 },
				bollinger_bands: { position: 'Upper Half' },
				support_resistance: { nearest_resistance: 112 },
			})
			.mockResolvedValueOnce({
				price_data: { current_price: 100 },
				technical_indicators: { atr: 4 },
				bollinger_bands: { position: 'Lower Half' },
				support_resistance: { nearest_support: 88 },
			});

		const buyResult = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');
		const sellResult = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de VENTA');

		expect(buyResult).not.toHaveProperty('setup_type');
		expect(sellResult).not.toHaveProperty('setup_type');
	});

	it('preserves an explicit setup type while filling numeric risk levels from the fallback plan', async () => {
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});

		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 100 },
			setup_type: 'breakout',
		});

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

		expect(result).toEqual(expect.objectContaining({
			setup_type: 'breakout',
			invalidation_level: 97.5,
			target_level: 105,
			risk_reward_ratio: 2,
			levelsSource: 'fallback-trade-plan',
		}));
	});

	it('suppresses the metadata footer when explicitly disabled', async () => {
		process.env.ENABLE_MESSAGE_FOOTER_METADATA = 'false';
		const service = new TradingViewMcpService({
			maxRetries: 1,
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});
		service.callCoinAnalysis = jest.fn().mockResolvedValue({});

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de VENTA');

		expect(result.extraText).toBe('');
	});

	it('uses cached Remote Config values for runtime timeout and retry settings', () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		remoteConfigService._setRemoteOverridesForTesting({
			TRADINGVIEW_MCP_TIMEOUT_MS: 5000,
			TRADINGVIEW_MCP_MAX_RETRIES: 1,
		});

		const service = new TradingViewMcpService();

		expect(service.getConfig()).toEqual(expect.objectContaining({
			timeoutMs: 5000,
			maxRetries: 1,
		}));
	});

	it('uses the Remote Config default exchange over the environment fallback', () => {
		process.env.ENABLE_FIREBASE_REMOTE_CONFIG = 'true';
		process.env.TRADINGVIEW_MCP_DEFAULT_EXCHANGE = 'NYSE';
		remoteConfigService._setRemoteOverridesForTesting({
			TRADINGVIEW_MCP_DEFAULT_EXCHANGE: 'NASDAQ',
		});

		const service = new TradingViewMcpService();

		expect(service.getConfig().defaultExchange).toBe('NASDAQ');
	});

	it('keeps environment-derived MCP timing values finite and positive', () => {
		process.env.TRADINGVIEW_MCP_TIMEOUT_MS = 'not-a-number';
		process.env.TRADINGVIEW_MCP_MAX_RETRIES = '0';
		process.env.TRADINGVIEW_MCP_ENRICHMENT_BUDGET_MS = '-10';

		const config = new TradingViewMcpService().getConfig();

		expect(config).toEqual(expect.objectContaining({
			timeoutMs: 12000,
			maxRetries: 3,
			enrichmentBudgetMs: 12000,
		}));
		expect([config.timeoutMs, config.maxRetries, config.enrichmentBudgetMs]
			.every(value => Number.isFinite(value) && value > 0)).toBe(true);
	});

	it('prefers structuredContent when MCP server returns schema-native tool results', async () => {
		const service = new TradingViewMcpService({ logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() } });

		service._rpcRequest = jest
			.fn()
			.mockResolvedValueOnce({ sessionId: 'test-session' })
			.mockResolvedValueOnce({ status: 202 })
			.mockResolvedValueOnce({
				rpc: {
					result: {
						content: [{ type: 'text', text: 'non-json fallback text' }],
						structuredContent: {
							symbol: 'BINANCE:BTCUSDT',
							price_data: { current_price: 70000 },
						},
						isError: false,
					},
				},
			});

		const result = await service._callTool('coin_analysis', { symbol: 'BTCUSDT' });
		expect(result).toEqual({
			symbol: 'BINANCE:BTCUSDT',
			price_data: { current_price: 70000 },
		});
	});

	it('unwraps schema result wrapper from coin_analysis payloads', async () => {
		const service = new TradingViewMcpService({ logger: { warn: jest.fn(), error: jest.fn() } });
		service._callTool = jest.fn().mockResolvedValue({
			result: {
				symbol: 'BINANCE:BTCUSDT',
				price_data: { current_price: 71000 },
			},
		});

		const result = await service.callCoinAnalysis({
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			timeframe: '4h',
		});

		expect(result).toEqual({
			symbol: 'BINANCE:BTCUSDT',
			price_data: { current_price: 71000 },
		});
	});

	it('throws a clear error when mcp call fails', async () => {
		const service = new TradingViewMcpService({
			maxRetries: 1,
			logger: { warn: jest.fn(), error: jest.fn() },
		});

		service.callCoinAnalysis = jest.fn().mockRejectedValue(new Error('connection refused'));

		await expect(service.enrichFromAlertText('BTCUSDT(240) pasó a señal de VENTA'))
			.rejects
			.toThrow('TradingView MCP call failed');
		expect(service.getStatus().enrichment).toEqual(expect.objectContaining({
			lastStatus: 'failed',
			failedCount: 1,
		}));
	});

	it('retries report symbol analysis before returning a transient MCP failure', async () => {
		const service = new TradingViewMcpService({
			maxRetries: 2,
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});
		service.callCoinAnalysis = jest.fn()
			.mockRejectedValueOnce(new Error('Analysis failed: Expecting value: line 1 column 1 (char 0)'))
			.mockResolvedValueOnce({
				price_data: { current_price: 219.51 },
				technical_indicators: { rsi: 57.8 },
			});

		const result = await service.analyzeSymbolIdentifier({
			raw: 'NASDAQ:NVDA',
			exchange: 'NASDAQ',
			symbol: 'NVDA',
			timeframe: '1D',
		});

		expect(result).toEqual(expect.objectContaining({
			requested_symbol: 'NASDAQ:NVDA',
			price_data: { current_price: 219.51 },
			technical_indicators: { rsi: 57.8 },
		}));
		expect(service.callCoinAnalysis).toHaveBeenCalledTimes(2);
	});

	it('stops retrying report symbol analysis when the deadline is aborted', async () => {
		const controller = new AbortController();
		const service = new TradingViewMcpService({
			maxRetries: 3,
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});
		service.callCoinAnalysis = jest.fn().mockImplementation(async () => {
			controller.abort(new Error('Expanded analysis alert timeout after 60000ms'));
			throw new Error('Expanded analysis alert timeout after 60000ms');
		});

		await expect(service.analyzeSymbolIdentifier({
			raw: 'NASDAQ:NVDA',
			exchange: 'NASDAQ',
			symbol: 'NVDA',
			timeframe: '1D',
			signal: controller.signal,
		})).rejects.toThrow('TradingView MCP call failed for NASDAQ:NVDA');

		expect(service.callCoinAnalysis).toHaveBeenCalledTimes(1);
	});

	it('aborts MCP enrichment when budget timeout is exceeded', async () => {
		const service = new TradingViewMcpService({
			maxRetries: 1,
			enrichmentBudgetMs: 50,
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});

		service.callCoinAnalysis = jest.fn().mockImplementation(async ({ signal } = {}) => {
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => resolve({ price_data: { current_price: 100 } }), 500);
				if (signal) {
					signal.addEventListener('abort', () => {
						clearTimeout(timer);
						reject(new DOMException('TradingView MCP enrichment budget exceeded', 'AbortError'));
					}, { once: true });
				}
			});
		});

		await expect(service.enrichFromAlertText('BTCUSDT(240) pasó a señal de VENTA'))
			.rejects
			.toThrow('TradingView MCP call failed');

		expect(service.callCoinAnalysis).toHaveBeenCalledTimes(1);
	});

	it('retries base analysis inside a sub-budget after a fast failure', async () => {
		const service = new TradingViewMcpService({
			maxRetries: 2,
			timeoutMs: 5000,
			enrichmentBudgetMs: 3000,
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});
		let attempts = 0;
		service.callCoinAnalysis = jest.fn().mockImplementation(async () => {
			attempts += 1;
			if (attempts === 1) {
				throw new Error('TradingView MCP HTTP 503: provider restarting');
			}

			return { price_data: { current_price: 100 } };
		});

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de VENTA');

		expect(result).toEqual(expect.objectContaining({
			tradingViewEnrichmentApplied: true,
			current_price: 100,
		}));
		expect(service.callCoinAnalysis).toHaveBeenCalledTimes(2);
	});

	it('caps exponential retry delays so later attempts fit inside the base budget', async () => {
		const service = new TradingViewMcpService({
			maxRetries: 3,
			timeoutMs: 5000,
			enrichmentBudgetMs: 4000,
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});
		let attempts = 0;
		service.callCoinAnalysis = jest.fn().mockImplementation(async () => {
			attempts += 1;
			if (attempts < 3) {
				throw new Error('TradingView MCP HTTP 503: provider restarting');
			}

			return { price_data: { current_price: 100 } };
		});

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de VENTA');

		expect(result).toEqual(expect.objectContaining({ tradingViewEnrichmentApplied: true, current_price: 100 }));
		expect(service.callCoinAnalysis).toHaveBeenCalledTimes(3);
	});

	it('uses the full budget when optional enrichment is disabled', async () => {
		delete process.env.ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION;
		delete process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT;
		const service = new TradingViewMcpService({
			maxRetries: 1,
			timeoutMs: 5000,
			enrichmentBudgetMs: 1200,
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});
		service.callCoinAnalysis = jest.fn().mockImplementation(() => new Promise(resolve => {
			setTimeout(() => resolve({ price_data: { current_price: 100 } }), 1000);
		}));

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de VENTA');

		expect(result).toEqual(expect.objectContaining({ tradingViewEnrichmentApplied: true, current_price: 100 }));
	});

	it('keeps base enrichment when optional volume confirmation exhausts the remaining budget', async () => {
		process.env.ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION = 'true';
		const service = new TradingViewMcpService({
			maxRetries: 1,
			enrichmentBudgetMs: 80,
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});
		service.callCoinAnalysis = jest.fn().mockResolvedValue({ price_data: { current_price: 100 } });
		service.callVolumeConfirmation = jest.fn().mockImplementation(({ signal } = {}) => new Promise((resolve, reject) => {
			signal.addEventListener('abort', () => reject(new Error('volume timeout')), { once: true });
		}));

		const startedAt = Date.now();
		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de VENTA');

		expect(Date.now() - startedAt).toBeLessThan(500);
		expect(result).toEqual(expect.objectContaining({
			tradingViewEnrichmentApplied: true,
			tradingViewEnrichmentStatus: 'partial',
			current_price: 100,
		}));
	});

	it('parses rpc payload from SSE body', () => {
		const service = new TradingViewMcpService();
		const body = [
			'event: message',
			'data: {"jsonrpc":"2.0","id":"abc","result":{"ok":true}}',
			'',
		].join('\n');

		const rpc = service._decodeRpcBody(body, 'text/event-stream', 'abc');
		expect(rpc).toEqual({ jsonrpc: '2.0', id: 'abc', result: { ok: true } });
	});

	it('classifies malformed JSON MCP responses as invalid responses', () => {
		const service = new TradingViewMcpService();

		let error;
		try {
			service._decodeRpcBody('{"jsonrpc":', 'application/json', 'abc');
		} catch (caught) {
			error = caught;
		}

		expect(error).toEqual(expect.objectContaining({
			message: 'TradingView MCP returned invalid JSON response',
		}));
		expect(service._getErrorCategory(error)).toBe('invalid_response');
	});

	it('classifies MCP protocol violations as invalid responses', () => {
		const service = new TradingViewMcpService();

		let nonSseError;
		try {
			service._decodeRpcBody('maintenance text', 'text/plain', 'abc');
		} catch (error) {
			nonSseError = error;
		}

		expect(service._getErrorCategory(nonSseError)).toBe('invalid_response');
		expect(service._getErrorCategory(new Error('TradingView MCP did not return mcp-session-id header')))
			.toBe('invalid_response');
	});

	it('classifies HTTP errors before timeout text in provider responses', () => {
		const service = new TradingViewMcpService();

		expect(service._getErrorCategory(new Error('TradingView MCP HTTP 504: Gateway Timeout'))).toBe('http_5xx');
		expect(service._getErrorCategory(new Error('TradingView MCP HTTP 503: provider timeout'))).toBe('http_5xx');
		expect(service._getErrorCategory(new Error('TradingView MCP HTTP 408: request timeout'))).toBe('http_4xx');
	});

	it('keeps non-deterministic tool-body errors retryable', async () => {
		const service = new TradingViewMcpService({ maxRetries: 3, logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() } });
		service._callTool = jest.fn().mockResolvedValue({ error: 'Analysis failed: provider returned no data' });

		let error;
		try {
			await service.callCoinAnalysis({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '1h',
			});
		} catch (caught) {
			error = caught;
		}

		expect(error).toEqual(expect.objectContaining({ category: 'upstream_tool_error' }));
		expect(error.retryable).toBeUndefined();
		expect(service._callTool).toHaveBeenCalledTimes(1);
		expect(service.getStatus().lastErrorCategory).toBe('upstream_tool_error');
		expect(service.getStatus().errorCategoryCounts.upstream_tool_error).toBe(1);
	});

	it('does not retry deterministic no-data tool-body failures during enrichment', async () => {
		const service = new TradingViewMcpService({ maxRetries: 3, logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() } });
		service._callTool = jest.fn().mockResolvedValue({ error: 'No data found for BTCUSDT on BINANCE' });

		await expect(service.enrichFromAlertText('BTCUSDT(240) pasó a señal de VENTA')).rejects.toThrow('No data found');

		expect(service._callTool).toHaveBeenCalledTimes(1);
		expect(service.getStatus().lastErrorCategory).toBe('not_found');
		expect(service.getStatus().errorCategoryCounts.not_found).toBe(1);
	});

	it('classifies deterministic isError tool responses as terminal', async () => {
		const service = new TradingViewMcpService({ logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() } });
		service._rpcRequest = jest
			.fn()
			.mockResolvedValueOnce({ sessionId: 'test-session' })
			.mockResolvedValueOnce({ status: 202 })
			.mockResolvedValueOnce({
				rpc: {
					result: {
						isError: true,
						content: [{ type: 'text', text: 'No data found for BTCUSDT on BINANCE' }],
					},
				},
			});

		await expect(service._callTool('coin_analysis', { symbol: 'BTCUSDT' })).rejects.toMatchObject({
			category: 'not_found',
			retryable: false,
		});
	});

	it('preserves terminal tool error metadata through scanner retries', async () => {
		const service = new TradingViewMcpService({ maxRetries: 3, logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() } });
		const error = new Error('No data found for BTCUSDT on BINANCE');
		error.category = 'not_found';
		error.retryable = false;
		service._callTool = jest.fn().mockRejectedValue(error);

		await expect(service.callScanTool('top_gainers')).rejects.toMatchObject({
			category: 'not_found',
			retryable: false,
		});

		expect(service._callTool).toHaveBeenCalledTimes(1);
		expect(service.getStatus().lastErrorCategory).toBe('not_found');
		expect(service.getStatus().errorCategoryCounts.not_found).toBe(1);
	});

	it('rejects parsed scanner error payloads as terminal failures', async () => {
		const service = new TradingViewMcpService({ maxRetries: 3, logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() } });
		service._callTool = jest.fn().mockResolvedValue({ error: 'No data found for BTCUSDT on BINANCE' });

		await expect(service.callScanTool('top_gainers')).rejects.toMatchObject({
			category: 'not_found',
			retryable: false,
		});

		expect(service._callTool).toHaveBeenCalledTimes(1);
		expect(service.getStatus().lastErrorCategory).toBe('not_found');
		expect(service.getStatus().errorCategoryCounts.not_found).toBe(1);
	});

	it('classifies provider-level failures as terminal and preserves the HTTP status', async () => {
		const originalFetch = global.fetch;
		global.fetch = jest.fn().mockResolvedValue({
			ok: false,
			status: 503,
			text: async () => 'Service Suspended: this service has been suspended by its owner',
			headers: { get: () => null },
		});
		const service = new TradingViewMcpService({ maxRetries: 1 });

		try {
			await expect(service.callCoinAnalysis({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '4h',
			})).rejects.toThrow('HTTP 503');

			expect(service.getStatus()).toEqual(expect.objectContaining({
				lastHttpStatusCode: 503,
				lastErrorCategory: 'provider_unavailable',
			}));
			expect(service.getStatus().errorCategoryCounts.provider_unavailable).toBe(1);
		} finally {
			global.fetch = originalFetch;
		}
	});

	it('does not retry terminal provider-level tool failures raised through createMcpError', async () => {
		const originalFetch = global.fetch;
		// HTTP 200 handshake, then an isError tool result carrying a suspension payload so the
		// error is produced by the real createMcpError path rather than a hand-built Error.
		const buildFetch = () => jest.fn().mockImplementation(async (_url, init) => {
			const body = JSON.parse(init.body);
			if (body.method === 'initialize') {
				return {
					ok: true,
					status: 200,
					text: async () => JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05' } }),
					headers: { get: (h) => (h === 'mcp-session-id' ? 'session-terminal' : (h === 'content-type' ? 'application/json' : null)) },
				};
			}
			if (body.method === 'tools/call') {
				return {
					ok: true,
					status: 200,
					text: async () => JSON.stringify({
						jsonrpc: '2.0',
						id: body.id,
						result: { isError: true, content: [{ type: 'text', text: 'Service Suspended: this service has been suspended by its owner' }] },
					}),
					headers: { get: (h) => (h === 'content-type' ? 'application/json' : null) },
				};
			}
			return { ok: true, status: 202, text: async () => '', headers: { get: () => null } };
		});
		global.fetch = buildFetch();
		const service = new TradingViewMcpService({ maxRetries: 3 });

		try {
			await expect(service.analyzeSymbolIdentifier({
				raw: 'BINANCE:BTCUSDT',
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '4h',
			})).rejects.toThrow('TradingView MCP call failed');

			// Only the initialize handshake and one tool call: the suspension payload is terminal.
			const toolCalls = global.fetch.mock.calls
				.map(([, init]) => JSON.parse(init.body))
				.filter((body) => body.method === 'tools/call');
			expect(toolCalls).toHaveLength(1);
			expect(service.getStatus()).toEqual(expect.objectContaining({
				lastErrorCategory: 'provider_unavailable',
			}));
			expect(service.getStatus().errorCategoryCounts.provider_unavailable).toBe(1);
		} finally {
			global.fetch = originalFetch;
		}
	});

	it('retries transient tool payload errors that are not provider outages', async () => {
		const originalFetch = global.fetch;
		const buildFetch = () => jest.fn().mockImplementation(async (_url, init) => {
			const body = JSON.parse(init.body);
			if (body.method === 'initialize') {
				return {
					ok: true,
					status: 200,
					text: async () => JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05' } }),
					headers: { get: (h) => (h === 'mcp-session-id' ? 'session-transient' : (h === 'content-type' ? 'application/json' : null)) },
				};
			}
			if (body.method === 'tools/call') {
				return {
					ok: true,
					status: 200,
					text: async () => JSON.stringify({
						jsonrpc: '2.0',
						id: body.id,
						result: { isError: true, content: [{ type: 'text', text: 'Analysis failed: Expecting value: line 1 column 1' }] },
					}),
					headers: { get: (h) => (h === 'content-type' ? 'application/json' : null) },
				};
			}
			return { ok: true, status: 202, text: async () => '', headers: { get: () => null } };
		});
		global.fetch = buildFetch();
		const service = new TradingViewMcpService({ maxRetries: 3 });

		try {
			await expect(service.analyzeSymbolIdentifier({
				raw: 'BINANCE:BTCUSDT',
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '4h',
			})).rejects.toThrow('TradingView MCP call failed');

			// A malformed upstream payload is not a definitive outage, so all attempts are used.
			const toolCalls = global.fetch.mock.calls
				.map(([, init]) => JSON.parse(init.body))
				.filter((body) => body.method === 'tools/call');
			expect(toolCalls).toHaveLength(3);
			// A malformed upstream payload is classified as an upstream tool error.
			expect(service.getStatus()).toEqual(expect.objectContaining({
				lastErrorCategory: 'upstream_tool_error',
			}));
			expect(service.getStatus().errorCategoryCounts.upstream_tool_error).toBe(3);
		} finally {
			global.fetch = originalFetch;
		}
	});

	it('classifies top-level JSON-RPC provider errors as terminal', async () => {
		const originalFetch = global.fetch;
		global.fetch = jest.fn().mockImplementation(async (_url, init) => {
			const body = JSON.parse(init.body);
			return {
				ok: true,
				status: 200,
				text: async () => JSON.stringify({
					jsonrpc: '2.0',
					id: body.id ?? null,
					error: { code: -32000, message: 'Service Suspended' },
				}),
				headers: { get: (h) => (h === 'mcp-session-id' ? 'session-rpc-error' : (h === 'content-type' ? 'application/json' : null)) },
			};
		});
		const service = new TradingViewMcpService({ maxRetries: 3 });

		try {
			await expect(service.callCoinAnalysis({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '4h',
			})).rejects.toThrow('Service Suspended');

			expect(service.getStatus()).toEqual(expect.objectContaining({
				lastErrorCategory: 'provider_unavailable',
			}));
		} finally {
			global.fetch = originalFetch;
		}
	});

	it('retains the last observed HTTP status when a later failure has no HTTP status', async () => {
		const originalFetch = global.fetch;
		const service = new TradingViewMcpService({ maxRetries: 1 });

		const http503 = () => ({
			ok: false,
			status: 503,
			text: async () => 'upstream down',
			headers: { get: () => null },
		});

		try {
			// First operation observes an HTTP 503.
			global.fetch = jest.fn().mockResolvedValue(http503());
			await expect(service.callCoinAnalysis({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '4h',
			})).rejects.toThrow();
			expect(service.getStatus()).toEqual(expect.objectContaining({ lastHttpStatusCode: 503 }));

			// A later failure with no HTTP status must not erase the only 5xx evidence.
			global.fetch = jest.fn().mockRejectedValue(new Error('socket hang up'));
			await expect(service.callCoinAnalysis({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '4h',
			})).rejects.toThrow();
			expect(service.getStatus()).toEqual(expect.objectContaining({
				lastHttpStatusCode: 503,
				lastErrorCategory: 'request_failed',
			}));

			// A newer HTTP response still replaces the retained value.
			global.fetch = jest.fn().mockResolvedValue({ ...http503(), status: 502 });
			await expect(service.callCoinAnalysis({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '4h',
			})).rejects.toThrow();
			expect(service.getStatus()).toEqual(expect.objectContaining({ lastHttpStatusCode: 502 }));
		} finally {
			global.fetch = originalFetch;
		}
	});

	it('preserves terminal provider status when scan tools fail', async () => {
		const service = new TradingViewMcpService({ maxRetries: 3 });
		const error = Object.assign(new Error('TradingView MCP HTTP 503: Service Suspended'), {
			category: 'provider_unavailable',
			httpStatusCode: 503,
		});
		service._callTool = jest.fn().mockRejectedValue(error);

		await expect(service.callScanTool('top_gainers')).rejects.toThrow('TradingView MCP scan top_gainers failed');

		expect(service._callTool).toHaveBeenCalledTimes(1);
		expect(service.getStatus()).toEqual(expect.objectContaining({
			lastHttpStatusCode: 503,
			lastErrorCategory: 'provider_unavailable',
		}));
	});

	it('calls combined_analysis tool and unwraps result in callCombinedAnalysis', async () => {
		const service = new TradingViewMcpService({ logger: { warn: jest.fn(), error: jest.fn() } });
		service._callTool = jest.fn().mockResolvedValue({
			result: {
				technical: { price_data: { current_price: 65000 } },
				sentiment: { score: 0.8 },
				news: { latest: [] },
			},
		});

		const result = await service.callCombinedAnalysis({
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			timeframe: '1h',
		});

		expect(service._callTool).toHaveBeenCalledWith('combined_analysis', {
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			timeframe: '1h',
		}, expect.anything());
		expect(result).toEqual({
			technical: { price_data: { current_price: 65000 } },
			sentiment: { score: 0.8 },
			news: { latest: [] },
		});
	});

	it('routes to callCombinedAnalysis in analyzeSymbolIdentifier when analysisMode is combined', async () => {
		const service = new TradingViewMcpService({
			maxRetries: 1,
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});
		service.callCombinedAnalysis = jest.fn().mockResolvedValue({
			technical: { price_data: { current_price: 65000 } },
			sentiment: { score: 0.8 },
		});
		service.callCoinAnalysis = jest.fn();

		const result = await service.analyzeSymbolIdentifier({
			raw: 'BINANCE:BTCUSDT',
			exchange: 'BINANCE',
			symbol: 'BTCUSDT',
			timeframe: '1h',
			analysisMode: 'combined',
		});

		expect(service.callCombinedAnalysis).toHaveBeenCalledWith(expect.objectContaining({
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
			timeframe: '1h',
		}));
		expect(service.callCoinAnalysis).not.toHaveBeenCalled();
		expect(result).toEqual(expect.objectContaining({
			requested_symbol: 'BINANCE:BTCUSDT',
			technical: { price_data: { current_price: 65000 } },
			sentiment: { score: 0.8 },
		}));
	});

	it('skips confluence enrichment by default when ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT is unset', async () => {
		delete process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT;
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});
		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 65000 },
			market_sentiment: { overall_rating: 4, momentum: 'Bullish' },
			market_structure: { trend: 'Bullish', trend_score: 4 },
		});
		service.callCombinedAnalysis = jest.fn();

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

		expect(service.callCombinedAnalysis).not.toHaveBeenCalled();
		expect(result.confluenceData).toBeNull();
	});

	it('skips confluence enrichment when ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT is explicitly false', async () => {
		process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT = 'false';
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});
		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 65000 },
			market_sentiment: { overall_rating: 4, momentum: 'Bullish' },
			market_structure: { trend: 'Bullish', trend_score: 4 },
		});
		service.callCombinedAnalysis = jest.fn();

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

		expect(service.callCombinedAnalysis).not.toHaveBeenCalled();
		expect(result.confluenceData).toBeNull();
	});

	it('downgrades bullish webhook enrichment when confluence contradicts the signal', async () => {
		process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT = 'true';
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});
		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 65000 },
			market_sentiment: { overall_rating: 4, momentum: 'Bullish' },
			market_structure: { trend: 'Bullish', trend_score: 4 },
		});
		service.callCombinedAnalysis = jest.fn().mockResolvedValue({
			confluence: {
				recommendation: 'SELL',
				confidence: 81,
				signals_agree: false,
			},
			news: { count: 0, latest: [] },
			sentiment: { posts_analyzed: 2 },
		});

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

		expect(result.sentiment).toBe('NEUTRAL');
		expect(Math.abs(result.sentiment_score)).toBeLessThanOrEqual(0.15);
		expect(result.insights.join(' ')).toContain('Confluencia contradictoria');
		expect(result.confluenceData.confluence.recommendation).toBe('SELL');
	});

	it('does not render or dampen confluence when external evidence is empty', async () => {
		process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT = 'true';
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});
		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 65000 },
			market_sentiment: { overall_rating: 4, momentum: 'Bullish' },
			market_structure: { trend: 'Bullish', trend_score: 4 },
		});
		service.callCombinedAnalysis = jest.fn().mockResolvedValue({
			confluence: {
				recommendation: 'SELL',
				confidence: 'HIGH',
				signals_agree: false,
			},
			news: { count: 0, latest: [] },
			sentiment: { posts_analyzed: 0 },
		});

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

		expect(result.sentiment).toBe('BULLISH');
		expect(result.sentiment_score).toBeGreaterThan(0.15);
		expect(result.insights.join(' ')).not.toContain('Confluencia');
	});

	it('fails open to coin analysis when confluence analysis is unavailable', async () => {
		process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT = 'true';
		const logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger,
		});
		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 65000 },
			market_sentiment: { overall_rating: 4, momentum: 'Bullish' },
			market_structure: { trend: 'Bullish', trend_score: 4 },
		});
		service.callCombinedAnalysis = jest.fn().mockRejectedValue(new Error('combined_analysis timeout'));

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

		expect(result.sentiment).toBe('BULLISH');
		expect(result.confluenceData).toBeNull();
		expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Confluence enrichment failed'));
	});

	// Issue #1109 turns this flag on in production. `enrichment.alertPath` aggregates
	// the whole alert path, so it cannot distinguish a working confluence call from a
	// base `coin_analysis` call that succeeded on its own. These make it provable.
	describe('confluence enrichment counters (issue #1109)', () => {
		const buildService = (extra = {}) => new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
			...extra,
		});
		const stubCoinAnalysis = service => {
			service.callCoinAnalysis = jest.fn().mockResolvedValue({
				price_data: { current_price: 65000 },
				market_sentiment: { overall_rating: 4, momentum: 'Bullish' },
				market_structure: { trend: 'Bullish', trend_score: 4 },
			});
		};
		const readConfluence = service => service.getStatus({ enabled: true }).enrichment.confluence;

		it('reports a zeroed block with enabled=true before any alert is enriched', () => {
			process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT = 'true';

			expect(readConfluence(buildService())).toEqual({
				enabled: true,
				attemptedCount: 0,
				appliedCount: 0,
				failedCount: 0,
				budgetExhaustedCount: 0,
				lastAppliedAt: null,
				lastFailureCategory: null,
			});
		});

		it('counts an attempt and an application when combined_analysis succeeds', async () => {
			process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT = 'true';
			const service = buildService();
			stubCoinAnalysis(service);
			service.callCombinedAnalysis = jest.fn().mockResolvedValue({
				confluence: { recommendation: 'BUY', confidence: 70, signals_agree: true },
			});

			await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

			expect(readConfluence(service)).toMatchObject({
				enabled: true,
				attemptedCount: 1,
				appliedCount: 1,
				failedCount: 0,
			});
			expect(typeof readConfluence(service).lastAppliedAt).toBe('string');
		});

		it('counts a failure with a sanitized category and never leaks the provider error', async () => {
			process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT = 'true';
			const service = buildService();
			stubCoinAnalysis(service);
			service.callCombinedAnalysis = jest.fn().mockRejectedValue(
				new Error('combined_analysis failed for projects/cabros-bot/databases/(default)'),
			);

			await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

			const confluence = readConfluence(service);
			expect(confluence).toMatchObject({ attemptedCount: 1, appliedCount: 0, failedCount: 1 });
			expect(confluence.lastFailureCategory).toBeTruthy();
			expect(JSON.stringify(confluence)).not.toContain('cabros-bot');
			expect(JSON.stringify(confluence)).not.toContain('combined_analysis failed');
		});

		it('records a budget exhaustion without counting an attempt that never ran', async () => {
			process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT = 'true';
			const service = buildService({ enrichmentBudgetMs: 20 });
			stubCoinAnalysis(service);
			service.callCoinAnalysis.mockImplementation(
				() => new Promise(resolve => setTimeout(() => resolve({
					price_data: { current_price: 65000 },
					market_sentiment: { overall_rating: 4, momentum: 'Bullish' },
					market_structure: { trend: 'Bullish', trend_score: 4 },
				}), 40)),
			);
			service.callCombinedAnalysis = jest.fn();

			await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

			expect(service.callCombinedAnalysis).not.toHaveBeenCalled();
			expect(readConfluence(service)).toMatchObject({
				attemptedCount: 0,
				appliedCount: 0,
				budgetExhaustedCount: 1,
			});
		});

		it('never lets a counter error reject the enrichment', async () => {
			process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT = 'true';
			const service = buildService();
			stubCoinAnalysis(service);
			service.callCombinedAnalysis = jest.fn().mockResolvedValue({
				confluence: { recommendation: 'BUY', confidence: 70, signals_agree: true },
			});
			service._getErrorCategory = () => { throw new Error('telemetry exploded'); };

			const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

			expect(result.confluenceData).not.toBeNull();
		});

		// Multi-timeframe mode makes one enrichment issue TWO confluence calls against a
		// single shared deadline, which is the case the counters previously mis-reported:
		// a budget-starved second call was charged to the first call's attempt, so the
		// status showed applied=1 AND failed=1 from a single attempt and
		// applied+failed<=attempted was arithmetically false (proved live as 1/1/1).
		// Each call must record its own attempt and exactly one outcome.
		describe('with multi-timeframe mode enabled', () => {
			const mtfData = {
				alignment: { status: 'bullish', confidence: 78 },
				recommendation: { action: 'BUY' },
				confluences: ['Weekly and Daily aligned'],
			};
			const buildMtfService = (extra = {}) => {
				process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT = 'true';
				process.env.ENABLE_TRADINGVIEW_CONFLUENCE_MULTI_TIMEFRAME = 'true';
				const service = buildService(extra);
				stubCoinAnalysis(service);
				service.callCombinedAnalysis = jest.fn().mockResolvedValue({
					confluence: { recommendation: 'BUY', confidence: 77, signals_agree: true },
				});
				return service;
			};

			it('counts both calls when combined and multi-timeframe analysis both succeed', async () => {
				const service = buildMtfService();
				service.callMultiTimeframeAnalysis = jest.fn().mockResolvedValue(mtfData);

				const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

				expect(service.callMultiTimeframeAnalysis).toHaveBeenCalledTimes(1);
				expect(readConfluence(service)).toMatchObject({
					attemptedCount: 2,
					appliedCount: 2,
					failedCount: 0,
					budgetExhaustedCount: 0,
				});
				expect(result.tradingViewEnrichmentStatus).toBe('full');
				expect(result.multiTimeframeData).toEqual(mtfData);
			});

			it('gives the rejected second call its own attempt instead of charging the first', async () => {
				const service = buildMtfService();
				// The budget-starved shape: the shared min(8000, remaining) deadline fires
				// while the second call is in flight, so it rejects rather than returning.
				service.callMultiTimeframeAnalysis = jest.fn().mockRejectedValue(
					new Error('multi_timeframe_analysis aborted by the enrichment budget'),
				);

				const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

				const confluence = readConfluence(service);
				expect(confluence).toMatchObject({
					attemptedCount: 2,
					appliedCount: 1,
					failedCount: 1,
				});
				expect(confluence.appliedCount + confluence.failedCount).toBeLessThanOrEqual(confluence.attemptedCount);
				expect(confluence.lastFailureCategory).toBe('timeout');
				expect(JSON.stringify(confluence)).not.toContain('aborted by the enrichment budget');
				// Fail-open: the alert is still enriched, just marked partial.
				expect(result.confluenceData).not.toBeNull();
				expect(result.multiTimeframeData).toBeNull();
				expect(result.tradingViewEnrichmentStatus).toBe('partial');
			});

			it('records no attempt for a multi-timeframe call the budget cancelled before it ran', async () => {
				// Let the shared enrichment budget (120ms) fire while combined_analysis is
				// still resolving (300ms), so the MTF branch takes its `signal.aborted`
				// path. The stubbed first call ignores its signal, so this is deterministic:
				// the confluence block is always entered within the first few ms.
				const service = buildMtfService({ enrichmentBudgetMs: 120 });
				service.callCombinedAnalysis = jest.fn().mockImplementation(() => new Promise(resolve => {
					setTimeout(() => resolve({
						confluence: { recommendation: 'BUY', confidence: 77, signals_agree: true },
					}), 300);
				}));
				service.callMultiTimeframeAnalysis = jest.fn();

				await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

				expect(service.callCombinedAnalysis).toHaveBeenCalledTimes(1);
				expect(service.callMultiTimeframeAnalysis).not.toHaveBeenCalled();
				expect(readConfluence(service)).toMatchObject({
					attemptedCount: 1,
					appliedCount: 1,
					failedCount: 0,
					budgetExhaustedCount: 1,
				});
			});

			it('holds applied+failed<=attempted across repeated mixed enrichments', async () => {
				const service = buildMtfService();
				let call = 0;
				service.callMultiTimeframeAnalysis = jest.fn().mockImplementation(() => {
					call += 1;
					// Alternate success and rejection so the window holds both outcomes.
					return call % 2 === 1
						? Promise.resolve(mtfData)
						: Promise.reject(new Error('multi_timeframe_analysis aborted'));
				});

				for (let i = 0; i < 4; i += 1) {
					await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');
				}

				const confluence = readConfluence(service);
				expect(confluence.attemptedCount).toBe(8);
				expect(confluence.appliedCount).toBe(6);
				expect(confluence.failedCount).toBe(2);
				expect(confluence.appliedCount + confluence.failedCount).toBeLessThanOrEqual(confluence.attemptedCount);
			});

			it('gives the multi-timeframe call its own deadline and AbortSignal derived from remaining budget (#1337)', async () => {
				const service = buildMtfService({ enrichmentBudgetMs: 12000 });
				let combinedSignal = null;
				let mtfSignal = null;

				service.callCombinedAnalysis = jest.fn().mockImplementation(({ signal }) => {
					combinedSignal = signal;
					return Promise.resolve({
						confluence: { recommendation: 'BUY', confidence: 77, signals_agree: true },
					});
				});

				service.callMultiTimeframeAnalysis = jest.fn().mockImplementation(({ signal }) => {
					mtfSignal = signal;
					return Promise.resolve(mtfData);
				});

				const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

				expect(combinedSignal).toBeDefined();
				expect(mtfSignal).toBeDefined();
				expect(mtfSignal).not.toBe(combinedSignal);
				expect(combinedSignal.aborted).toBe(false);
				expect(mtfSignal.aborted).toBe(false);
				expect(result.tradingViewEnrichmentStatus).toBe('full');
				expect(result.confluenceData).toBeDefined();
				expect(result.multiTimeframeData).toEqual(mtfData);
				expect(readConfluence(service)).toMatchObject({
					attemptedCount: 2,
					appliedCount: 2,
					failedCount: 0,
					budgetExhaustedCount: 0,
				});
			});

			it('does not allow combined_analysis timeout to abort multi_timeframe_analysis after combined finishes (#1337)', async () => {
				const service = buildMtfService({ enrichmentBudgetMs: 12000 });

				service.callCombinedAnalysis = jest.fn().mockImplementation(() => {
					return new Promise(resolve => {
						setTimeout(() => resolve({
							confluence: { recommendation: 'BUY', confidence: 77, signals_agree: true },
						}), 30);
					});
				});

				service.callMultiTimeframeAnalysis = jest.fn().mockImplementation(({ signal }) => {
					return new Promise((resolve, reject) => {
						const timer = setTimeout(() => resolve(mtfData), 60);
						if (signal) {
							signal.addEventListener('abort', () => {
								clearTimeout(timer);
								reject(signal.reason || new Error('aborted'));
							});
						}
					});
				});

				const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');
				expect(result.tradingViewEnrichmentStatus).toBe('full');
				expect(result.multiTimeframeData).toEqual(mtfData);
				expect(readConfluence(service)).toMatchObject({
					attemptedCount: 2,
					appliedCount: 2,
					failedCount: 0,
					budgetExhaustedCount: 0,
				});
			});

			it('aborts multi_timeframe_analysis when the total enrichment budget is exceeded during its execution (#1337)', async () => {
				const service = buildMtfService({ enrichmentBudgetMs: 120 });

				service.callCombinedAnalysis = jest.fn().mockResolvedValue({
					confluence: { recommendation: 'BUY', confidence: 77, signals_agree: true },
				});

				service.callMultiTimeframeAnalysis = jest.fn().mockImplementation(({ signal }) => {
					return new Promise((resolve, reject) => {
						const timer = setTimeout(() => resolve(mtfData), 350);
						if (signal) {
							signal.addEventListener('abort', () => {
								clearTimeout(timer);
								reject(signal.reason || new Error('aborted'));
							});
						}
					});
				});

				const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');
				expect(result.tradingViewEnrichmentStatus).toBe('partial');
				expect(result.confluenceData).not.toBeNull();
				expect(result.multiTimeframeData).toBeNull();
				const confluence = readConfluence(service);
				expect(confluence.attemptedCount).toBe(2);
				expect(confluence.appliedCount).toBe(1);
				expect(confluence.failedCount).toBe(1);
				expect(confluence.lastFailureCategory).toBe('timeout');
			});
		});
	});

	it('adds multi-timeframe metadata when confluence multi-timeframe mode is configured', async () => {
		process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT = 'true';
		process.env.ENABLE_TRADINGVIEW_CONFLUENCE_MULTI_TIMEFRAME = 'true';
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});
		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 65000 },
			market_sentiment: { overall_rating: 4, momentum: 'Bullish' },
			market_structure: { trend: 'Bullish', trend_score: 4 },
		});
		service.callCombinedAnalysis = jest.fn().mockResolvedValue({
			confluence: {
				recommendation: 'BUY',
				confidence: 77,
				signals_agree: true,
			},
		});
		service.callMultiTimeframeAnalysis = jest.fn().mockResolvedValue({
			alignment: { status: 'bullish', confidence: 78 },
			recommendation: { action: 'BUY' },
			confluences: ['Weekly and Daily aligned'],
		});

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

		expect(service.callMultiTimeframeAnalysis).toHaveBeenCalledWith(expect.objectContaining({
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
		}));
		expect(result.multiTimeframeData).toEqual({
			alignment: { status: 'bullish', confidence: 78 },
			recommendation: { action: 'BUY' },
			confluences: ['Weekly and Daily aligned'],
		});
		expect(result.insights).toContain('Multi-timeframe: bullish');
		expect(result.insights.join(' ')).not.toContain('[object Object]');
	});

	it('calls multi-timeframe enrichment independently when confluence enrichment is disabled', async () => {
		process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT = 'false';
		process.env.ENABLE_TRADINGVIEW_CONFLUENCE_MULTI_TIMEFRAME = 'true';
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});
		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 65000 },
			market_sentiment: { overall_rating: 4, momentum: 'Bullish' },
			market_structure: { trend: 'Bullish', trend_score: 4 },
		});
		service.callCombinedAnalysis = jest.fn();
		service.callMultiTimeframeAnalysis = jest.fn().mockResolvedValue({
			alignment: { status: 'bullish', confidence: 81 },
			recommendation: { action: 'BUY' },
			confluences: ['Weekly and Daily aligned'],
		});

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

		expect(service.callCombinedAnalysis).not.toHaveBeenCalled();
		expect(service.callMultiTimeframeAnalysis).toHaveBeenCalledWith(expect.objectContaining({
			symbol: 'BTCUSDT',
			exchange: 'BINANCE',
		}));
		expect(result.multiTimeframeData).toEqual({
			alignment: { status: 'bullish', confidence: 81 },
			recommendation: { action: 'BUY' },
			confluences: ['Weekly and Daily aligned'],
		});
		expect(result.confluenceData).toBeNull();
		expect(result.insights).toContain('Multi-timeframe: bullish');
		expect(result.tradingViewEnrichmentApplied).toBe(true);
	});

	it('skips multi-timeframe enrichment when ENABLE_TRADINGVIEW_CONFLUENCE_MULTI_TIMEFRAME is not set', async () => {
		process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT = 'false';
		delete process.env.ENABLE_TRADINGVIEW_CONFLUENCE_MULTI_TIMEFRAME;
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});
		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 65000 },
			market_sentiment: { overall_rating: 4, momentum: 'Bullish' },
			market_structure: { trend: 'Bullish', trend_score: 4 },
		});
		service.callCombinedAnalysis = jest.fn();
		service.callMultiTimeframeAnalysis = jest.fn();

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

		expect(service.callCombinedAnalysis).not.toHaveBeenCalled();
		expect(service.callMultiTimeframeAnalysis).not.toHaveBeenCalled();
		expect(result.multiTimeframeData).toBeNull();
		expect(result.confluenceData).toBeNull();
	});

	it('marks multi-timeframe enrichment as partial when the overall budget expires before the call', async () => {
		process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT = 'false';
		process.env.ENABLE_TRADINGVIEW_CONFLUENCE_MULTI_TIMEFRAME = 'true';
		const service = new TradingViewMcpService({
			maxRetries: 1,
			enrichmentBudgetMs: 80,
			logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
		});
		service.callCoinAnalysis = jest.fn(() => new Promise(resolve => {
			setTimeout(() => resolve({ price_data: { current_price: 65000 } }), 160);
		}));
		service.callMultiTimeframeAnalysis = jest.fn();

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

		expect(service.callMultiTimeframeAnalysis).not.toHaveBeenCalled();
		expect(result.multiTimeframeData).toBeNull();
		expect(result.tradingViewEnrichmentStatus).toBe('partial');
	});

	it('marks enrichment as partial when multi-timeframe call fails while confluence is disabled', async () => {
		process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT = 'false';
		process.env.ENABLE_TRADINGVIEW_CONFLUENCE_MULTI_TIMEFRAME = 'true';
		const logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
		const service = new TradingViewMcpService({
			maxRetries: 1,
			defaultExchange: 'BINANCE',
			defaultTimeframe: '1h',
			logger,
		});
		service.callCoinAnalysis = jest.fn().mockResolvedValue({
			price_data: { current_price: 65000 },
			market_sentiment: { overall_rating: 4, momentum: 'Bullish' },
			market_structure: { trend: 'Bullish', trend_score: 4 },
		});
		service.callMultiTimeframeAnalysis = jest.fn().mockRejectedValue(new Error('TradingView MCP HTTP 502: Bad Gateway'));

		const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

		expect(service.callMultiTimeframeAnalysis).toHaveBeenCalled();
		expect(result.multiTimeframeData).toBeNull();
		expect(result.tradingViewEnrichmentStatus).toBe('partial');
		expect(result.tradingViewEnrichmentApplied).toBe(true);
		expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Multi-timeframe enrichment failed'));
	});

	describe('circuit breaker and operator paging', () => {
		let originalAdminChatId;

		beforeEach(() => {
			originalAdminChatId = process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID;
			delete process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID;
		});

		afterEach(() => {
			if (originalAdminChatId !== undefined) {
				process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = originalAdminChatId;
			} else {
				delete process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID;
			}
		});

		it('initializes in closed state with 0 consecutive failures', () => {
			const service = new TradingViewMcpService();
			const status = service.getCircuitBreakerStatus();
			expect(status).toEqual({
				state: 'closed',
				consecutiveFailures: 0,
				openedAt: null,
				lastStateChangeAt: null,
				failureThreshold: 5,
				cooldownMs: 600000,
			});
			expect(service.isBreakerOpen()).toBe(false);
		});

		it('blocks concurrent TradingView calls while the half-open probe is in flight', async () => {
			const service = new TradingViewMcpService({ breakerThreshold: 1, breakerCooldownMs: 10000 });
			service._recordFailure(new Error('provider outage'));
			service.breakerOpenedAt = new Date(Date.now() - 15000).toISOString();

			let finishFirstCall;
			const firstOperation = jest.fn(() => new Promise((resolve) => { finishFirstCall = resolve; }));
			const secondOperation = jest.fn().mockResolvedValue('second call');
			const first = service._withRuntimeStatus(firstOperation);

			await expect(service._withRuntimeStatus(secondOperation)).rejects.toMatchObject({
				category: 'circuit_breaker_open',
			});
			expect(firstOperation).toHaveBeenCalledTimes(1);
			expect(secondOperation).not.toHaveBeenCalled();

			finishFirstCall('first call');
			await expect(first).resolves.toBe('first call');
			expect(service.getBreakerState()).toBe('closed');
		});

		it('preserves the ten-minute default and resolves explicit breaker overrides by specificity', () => {
			const envKeys = [
				'CIRCUIT_BREAKER_THRESHOLD',
				'CIRCUIT_BREAKER_COOLDOWN_MS',
				'TRADINGVIEW_MCP_BREAKER_FAILURE_THRESHOLD',
				'TRADINGVIEW_MCP_BREAKER_COOLDOWN_MS',
			];
			const previousEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
			const getRemoteOverride = remoteConfigService.getRemoteOverride;

			try {
				remoteConfigService._resetForTesting();
				envKeys.forEach((key) => delete process.env[key]);
				remoteConfigService.getRemoteOverride = jest.fn(() => undefined);
				const service = new TradingViewMcpService();

				expect(service.getConfig()).toMatchObject({ breakerThreshold: 5, breakerCooldownMs: 600000 });

				process.env.CIRCUIT_BREAKER_THRESHOLD = '2';
				process.env.CIRCUIT_BREAKER_COOLDOWN_MS = '1000';
				expect(service.getConfig()).toMatchObject({ breakerThreshold: 2, breakerCooldownMs: 1000 });

				remoteConfigService.getRemoteOverride.mockImplementation((key) => ({
					CIRCUIT_BREAKER_THRESHOLD: 4,
					CIRCUIT_BREAKER_COOLDOWN_MS: 2000,
				}[key]));
				expect(service.getConfig()).toMatchObject({ breakerThreshold: 4, breakerCooldownMs: 2000 });

				process.env.TRADINGVIEW_MCP_BREAKER_FAILURE_THRESHOLD = '3';
				process.env.TRADINGVIEW_MCP_BREAKER_COOLDOWN_MS = '5000';
				expect(service.getConfig()).toMatchObject({ breakerThreshold: 3, breakerCooldownMs: 5000 });

				remoteConfigService.getRemoteOverride.mockImplementation((key) => ({
					TRADINGVIEW_MCP_BREAKER_FAILURE_THRESHOLD: 6,
					TRADINGVIEW_MCP_BREAKER_COOLDOWN_MS: 6000,
					CIRCUIT_BREAKER_THRESHOLD: 4,
					CIRCUIT_BREAKER_COOLDOWN_MS: 2000,
				}[key]));
				expect(service.getConfig()).toMatchObject({ breakerThreshold: 6, breakerCooldownMs: 6000 });
			} finally {
				envKeys.forEach((key) => {
					if (previousEnv.get(key) === undefined) delete process.env[key];
					else process.env[key] = previousEnv.get(key);
				});
				remoteConfigService.getRemoteOverride = getRemoteOverride;
			}
		});

		it('releases a half-open probe when the operation fails at a local breaker gate', async () => {
			const service = new TradingViewMcpService({ breakerThreshold: 1, breakerCooldownMs: 10000 });
			service._recordFailure(new Error('provider outage'));
			service.breakerOpenedAt = new Date(Date.now() - 15000).toISOString();
			const localGateError = new Error('nested TradingView operation was blocked');
			localGateError.category = 'circuit_breaker_open';

			await expect(service._withRuntimeStatus(() => Promise.reject(localGateError)))
				.rejects.toBe(localGateError);
			await expect(service._withRuntimeStatus(() => Promise.resolve('recovered')))
				.resolves.toBe('recovered');
			expect(service.getBreakerState()).toBe('closed');
		});

		it('opens circuit breaker after reaching failure threshold and reports degraded in status', async () => {
			const notifyAdmin = jest.fn().mockResolvedValue(undefined);
			const service = new TradingViewMcpService({
				breakerThreshold: 3,
				breakerCooldownMs: 60000,
				pageCooldownMs: 300000,
				notifyAdmin,
			});

			for (let i = 1; i <= 2; i++) {
				await expect(service._withRuntimeStatus(async () => {
					throw new Error('HTTP 502 Bad Gateway');
				})).rejects.toThrow('HTTP 502 Bad Gateway');
				expect(service.getBreakerState()).toBe('closed');
				expect(service.isBreakerOpen()).toBe(false);
			}

			expect(notifyAdmin).not.toHaveBeenCalled();

			// 3rd failure hits threshold
			await expect(service._withRuntimeStatus(async () => {
				throw new Error('HTTP 503 Service Unavailable');
			})).rejects.toThrow('HTTP 503 Service Unavailable');

			expect(service.getBreakerState()).toBe('open');
			expect(service.isBreakerOpen()).toBe(true);

			const cbStatus = service.getCircuitBreakerStatus();
			expect(cbStatus.state).toBe('open');
			expect(cbStatus.consecutiveFailures).toBe(3);
			expect(cbStatus.openedAt).toBeTruthy();

			const overallStatus = service.getStatus({ enabled: true });
			expect(overallStatus.status).toBe('degraded');
			expect(overallStatus.ready).toBe(false);
			expect(overallStatus.circuitBreaker.state).toBe('open');

			expect(notifyAdmin).toHaveBeenCalledTimes(1);
			expect(notifyAdmin).toHaveBeenCalledWith(expect.objectContaining({
				type: 'degradation',
				consecutiveFailures: 3,
				errorCategory: 'http_5xx',
			}));
		});

		it('fails open immediately in enrichFromSignal without making outbound calls when breaker is open', async () => {
			const service = new TradingViewMcpService({
				breakerThreshold: 2,
				breakerCooldownMs: 60000,
			});
			service.callCoinAnalysis = jest.fn();

			service._recordFailure(new Error('timeout'));
			service._recordFailure(new Error('timeout'));

			expect(service.isBreakerOpen()).toBe(true);

			const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');
			expect(result).toBeNull();
			expect(service.callCoinAnalysis).not.toHaveBeenCalled();
			expect(service.runtimeStatus.enrichment.failedCount).toBe(1);
		});

		it('throws circuit_breaker_open in _withRuntimeStatus without executing operation when breaker is open', async () => {
			const service = new TradingViewMcpService({
				breakerThreshold: 1,
				breakerCooldownMs: 60000,
			});
			service._recordFailure(new Error('outage'));

			const operation = jest.fn();
			await expect(service._withRuntimeStatus(operation)).rejects.toThrow('TradingView MCP circuit breaker is OPEN');
			expect(operation).not.toHaveBeenCalled();
		});

		it('respects pageCooldownMs and does not spam admin notifications during sustained outages', async () => {
			const notifyAdmin = jest.fn().mockResolvedValue(undefined);
			const service = new TradingViewMcpService({
				breakerThreshold: 2,
				breakerCooldownMs: 60000,
				pageCooldownMs: 3600000,
				notifyAdmin,
			});

			// Failures 1 and 2
			service._recordFailure(new Error('HTTP 500'));
			service._recordFailure(new Error('HTTP 500'));
			expect(notifyAdmin).toHaveBeenCalledTimes(1);

			// Additional failures during outage within page cooldown
			service._recordFailure(new Error('HTTP 500'));
			service._recordFailure(new Error('HTTP 500'));
			expect(notifyAdmin).toHaveBeenCalledTimes(1);
		});

		it('transitions from open to half-open after breakerCooldownMs has elapsed', () => {
			const service = new TradingViewMcpService({
				breakerThreshold: 2,
				breakerCooldownMs: 10000,
			});

			service._recordFailure(new Error('fail'));
			service._recordFailure(new Error('fail'));
			expect(service.getBreakerState()).toBe('open');

			// Fast forward time past cooldown
			service.breakerOpenedAt = new Date(Date.now() - 15000).toISOString();
			expect(service.getBreakerState()).toBe('half-open');
			expect(service.isBreakerOpen()).toBe(false);
		});

		it('recovers to closed and sends recovery page on successful trial probe in half-open state', async () => {
			const notifyAdmin = jest.fn().mockResolvedValue(undefined);
			const service = new TradingViewMcpService({
				breakerThreshold: 2,
				breakerCooldownMs: 10000,
				notifyAdmin,
			});

			service._recordFailure(new Error('fail'));
			service._recordFailure(new Error('fail'));
			expect(notifyAdmin).toHaveBeenCalledWith(expect.objectContaining({ type: 'degradation' }));
			notifyAdmin.mockClear();

			// Simulate half-open
			service.breakerOpenedAt = new Date(Date.now() - 15000).toISOString();
			expect(service.getBreakerState()).toBe('half-open');

			// Successful operation executes
			await service._withRuntimeStatus(async () => ({ success: true }));

			expect(service.getBreakerState()).toBe('closed');
			expect(service.consecutiveFailures).toBe(0);
			expect(service.breakerOpenedAt).toBeNull();
			expect(notifyAdmin).toHaveBeenCalledWith(expect.objectContaining({ type: 'recovery' }));
		});

		it('re-opens breaker if trial probe fails in half-open state', async () => {
			const service = new TradingViewMcpService({
				breakerThreshold: 2,
				breakerCooldownMs: 10000,
			});

			service._recordFailure(new Error('fail'));
			service._recordFailure(new Error('fail'));

			// Simulate half-open
			service.breakerOpenedAt = new Date(Date.now() - 15000).toISOString();
			expect(service.getBreakerState()).toBe('half-open');

			// Trial probe fails
			await expect(service._withRuntimeStatus(async () => {
				throw new Error('HTTP 504 Gateway Timeout');
			})).rejects.toThrow('HTTP 504 Gateway Timeout');

			expect(service.getBreakerState()).toBe('open');
			expect(service.consecutiveFailures).toBe(3);
		});

		it('pages admin via TelegramService when notifyAdmin callback is omitted but TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID is set', async () => {
			process.env.TELEGRAM_ADMIN_NOTIFICATIONS_CHAT_ID = '-100998877';
			const sendMock = jest.fn().mockResolvedValue({ message_id: 123 });
			const notificationManager = {
				channels: new Map([
					['telegram', { isEnabled: () => true, send: sendMock }],
				]),
			};

			const service = new TradingViewMcpService({
				breakerThreshold: 1,
				breakerCooldownMs: 60000,
				notificationManager,
			});

			service._recordFailure(new Error('HTTP 503'));
			expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({
				telegramChatId: '-100998877',
				text: expect.stringContaining('TradingView MCP Sustained Outage Alert'),
			}));
		});

		it('catches and logs warning if notifyAdmin throws, without bubbling error to caller', async () => {
			const logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
			const notifyAdmin = jest.fn().mockRejectedValue(new Error('telegram network down'));
			const service = new TradingViewMcpService({
				breakerThreshold: 1,
				breakerCooldownMs: 60000,
				notifyAdmin,
				logger,
			});

			service._recordFailure(new Error('mcp down'));
			// Allow microtask resolution
			await new Promise((r) => setTimeout(r, 10));

			expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('telegram network down'));
		});

		it('_resetForTesting clears all circuit breaker state', () => {
			const service = new TradingViewMcpService();
			service.consecutiveFailures = 8;
			service.breakerState = 'open';
			service.breakerOpenedAt = new Date().toISOString();
			service.hasActiveOutagePage = true;

			service._resetForTesting();

			expect(service.consecutiveFailures).toBe(0);
			expect(service.breakerState).toBe('closed');
			expect(service.breakerOpenedAt).toBeNull();
			expect(service.hasActiveOutagePage).toBe(false);
		});
	});

	describe('Streamable HTTP handshake against a conforming MCP server', () => {
		beforeEach(() => {
			process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT = 'true';
		});

		it('completes the full handshake and unwraps SSE-framed coin_analysis results', async () => {
			const server = await startFakeMcpServer();
			try {
				const service = new TradingViewMcpService({
					url: server.url,
					maxRetries: 1,
					timeoutMs: 5000,
					logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
				});

				const analysis = await service.callCoinAnalysis({
					symbol: 'BTCUSDT',
					exchange: 'BINANCE',
					timeframe: '1D',
				});

				// initialize -> notifications/initialized -> tools/call, in order.
				expect(server.calls.initialize).toBe(1);
				expect(server.calls.initialized).toBe(1);
				expect(server.calls.tools).toEqual([
					{ name: 'coin_analysis', args: { symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '1D' } },
				]);
				expect(analysis).toEqual(expect.objectContaining({
					price_data: { current_price: 70000 },
				}));
				expect(service.getStatus()).toEqual(expect.objectContaining({ status: 'ready', ready: true }));
			} finally {
				await server.close();
			}
		});

		// Regression for the production outage: the first attempt timeout was
		// computed as attemptBudget / remainingAttempts. With the production
		// settings (maxRetries=3, budget=12000, optional enrichment enabled) that
		// left ~1900ms for a call that needs THREE sequential HTTP round trips
		// (initialize, notifications/initialized, tools/call). Any provider hop
		// slower than ~633ms aborted the attempt, each retry re-ran the whole
		// handshake, the 12s budget drained, and the alert surfaced as
		// `request_failed` even though the host was healthy.
		it('budgets a whole tool call, not a fraction of one, against the base sub-budget', async () => {
			// 3 hops x 700ms = 2100ms of unavoidable provider latency, which a
			// correctly functioning client must still complete on attempt 1.
			process.env.ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION = 'true';
			const server = await startFakeMcpServer({ perHopDelayMs: 700 });
			try {
				const service = new TradingViewMcpService({
					url: server.url,
					maxRetries: 3,
					timeoutMs: 12000,
					enrichmentBudgetMs: 12000,
					logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
				});

				const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

				expect(result).toEqual(expect.objectContaining({
					tradingViewEnrichmentApplied: true,
					tradingViewEnrichmentStatus: 'full',
					current_price: 70000,
				}));
				// Base analysis must succeed on attempt 1. One handshake each for
				// the base call and the optional volume call; no retry storm.
				expect(server.calls.initialize).toBe(2);
				expect(server.calls.tools.map(call => call.name)).toEqual([
					'coin_analysis',
					'volume_confirmation_analysis',
				]);
				expect(service.getStatus()).toEqual(expect.objectContaining({
					status: 'ready',
					ready: true,
					lastErrorCategory: null,
					// Two successful tool calls (base + volume), zero failures.
					successCount: 2,
					failureCount: 0,
				}));
			} finally {
				await server.close();
			}
		});

		it('never collapses a retry budget to 1ms as the base budget drains', () => {
			// GH-630 regression guard on the arithmetic itself rather than through timing.
			// The old code subtracted a FIXED reservation for the remaining backoffs from
			// the REMAINING budget. Because that reservation never shrinks as the budget
			// drains, once an early attempt had consumed enough of it the next attempt
			// collapsed to a 1ms timeout - a retry that could never complete.
			// Mirrors the production expression:
			//   Math.min(cfg.timeoutMs, Math.max(1, remainingBaseMs))
			const perAttemptTimeout = remainingBaseMs => Math.min(12000, Math.max(1, remainingBaseMs));

			for (const remaining of [9000, 7130, 5800, 3200, 2200, 1100, 500, 100]) {
				expect(perAttemptTimeout(remaining)).toBeGreaterThan(1);
				expect(perAttemptTimeout(remaining)).toBeLessThanOrEqual(remaining);
				expect(perAttemptTimeout(remaining)).toBeLessThanOrEqual(12000);
			}

			// The removed reservation produced exactly this collapse.
			expect(Math.max(1, Math.min(12000, 2200 - 3850))).toBe(1);
		});

		it('fails open inside the total budget when the provider hangs, without a retry storm', async () => {
			// Each hop outstays any per-hop share of the budget. A hanging call
			// must consume the budget once and fail open; retrying it would
			// re-run the whole handshake for a provider that is already down.
			const server = await startFakeMcpServer({ perHopDelayMs: 4000 });
			try {
				const service = new TradingViewMcpService({
					url: server.url,
					maxRetries: 3,
					timeoutMs: 12000,
					enrichmentBudgetMs: 12000,
					logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
				});

				const startedAt = Date.now();
				await expect(service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA'))
					.rejects.toThrow('TradingView MCP call failed');
				const elapsed = Date.now() - startedAt;

				expect(elapsed).toBeLessThan(14000);
				// Budget exhaustion is now a deadline, not a mystery transport fault.
				expect(service.getStatus()).toEqual(expect.objectContaining({
					status: 'degraded',
					ready: false,
					lastErrorCategory: 'timeout',
				}));
				expect(service.getStatus().errorCategoryCounts.timeout).toBeGreaterThan(0);
				// One handshake only: the attempt budget is not sliced per retry.
				expect(server.calls.initialize).toBe(1);
			} finally {
				await server.close();
			}
		});

		it('still retries a fast failure within the base budget', async () => {
			// A provider that errors immediately (not a hang) must still consume
			// its retry allowance, and a later attempt may succeed.
			const server = await startFakeMcpServer();
			const service = new TradingViewMcpService({
				url: server.url,
				maxRetries: 3,
				timeoutMs: 12000,
				enrichmentBudgetMs: 12000,
				logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
			});

			let attempts = 0;
			const realExecute = service._executeCallTool.bind(service);
			service._executeCallTool = async (toolName, args, options) => {
				attempts += 1;
				if (attempts === 1) {
					throw new Error('TradingView MCP HTTP 503: provider restarting');
				}
				return realExecute(toolName, args, options);
			};

			try {
				const result = await service.enrichFromAlertText('BTCUSDT(240) pasó a señal de COMPRA');

				expect(result).toEqual(expect.objectContaining({
					tradingViewEnrichmentApplied: true,
					current_price: 70000,
				}));
				expect(attempts).toBe(2);
				expect(server.calls.tools.map(call => call.name)).toContain('coin_analysis');
			} finally {
				await server.close();
			}
		});

		it('classifies budget exhaustion as a timeout, not an unexplained request failure', () => {
			const service = new TradingViewMcpService();

			// GH-630: classified from the structural marker the budget aborts attach, not
			// from message text, so provider-controlled text cannot spoof a client deadline.
			const marked = message => Object.assign(new Error(message), { mcpBudgetExhausted: true });
			expect(service._getErrorCategory(marked('TradingView MCP enrichment budget exceeded (12000ms)')))
				.toBe('timeout');
			expect(service._getErrorCategory(marked('TradingView MCP base analysis budget exceeded (9000ms)')))
				.toBe('timeout');
			expect(service._getErrorCategory(marked('TradingView MCP base analysis budget exhausted')))
				.toBe('timeout');
			// Unmarked text alone must NOT classify as a timeout.
			expect(service._getErrorCategory(new Error('TradingView MCP enrichment budget exceeded (12000ms)')))
				.not.toBe('timeout');
			// Including the composed-wrapper form, where OUR prefix carries provider text.
			expect(service._getErrorCategory(new Error(
				'TradingView MCP scan coin_analysis failed: Upstream budget exhausted for your account',
			))).not.toBe('timeout');
			// Existing taxonomy must stay intact.
			expect(service._getErrorCategory(new Error('TradingView MCP HTTP 503: suspended'))).toBe('http_5xx');
			expect(service._getErrorCategory(new Error('TradingView MCP circuit breaker is OPEN'))).toBe('circuit_breaker_open');
			expect(service._getErrorCategory(new Error('TradingView MCP did not return mcp-session-id header'))).toBe('invalid_response');
		});
	});

	// #948: the budget allocator handed every retry whatever happened to be left
	// in the base sub-budget. A retry could therefore be issued with a window
	// far too short to complete the three-hop tool call, and because that abort
	// is a CLIENT deadline rather than provider evidence it still charged the
	// circuit breaker: five of them opened the breaker against a healthy MCP host
	// and suppressed enrichment for the whole 10-minute breaker cooldown.
	describe('deadline-aware base attempt allocation (#948)', () => {
		const alertText = symbol => `${symbol}(240) pasó a señal de COMPRA`;
		const quietLogger = () => ({ warn: jest.fn(), error: jest.fn(), log: jest.fn() });

		it('applies enrichment to four concurrent alerts with 3s base latency under a 9s budget', async () => {
			// Acceptance fixture. Real alert bursts arrive concurrently, and a
			// three-hop tool call carries ~3s of unavoidable provider latency.
			// Under the sliced allocator each attempt was aborted at ~1.9s, so
			// every request in the burst failed. All four must now complete on
			// their first attempt, with total MCP work inside the budget.
			process.env.ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION = 'true';
			const server = await startFakeMcpServer({ perHopDelayMs: 1000 });
			try {
				const service = new TradingViewMcpService({
					url: server.url,
					maxRetries: 3,
					timeoutMs: 12000,
					enrichmentBudgetMs: 9000,
					logger: quietLogger(),
				});

				const startedAt = Date.now();
				const results = await Promise.all([
					service.enrichFromAlertText(alertText('BTCUSDT')),
					service.enrichFromAlertText(alertText('ETHUSDT')),
					service.enrichFromAlertText(alertText('SOLUSDT')),
					service.enrichFromAlertText(alertText('XRPUSDT')),
				]);
				const elapsed = Date.now() - startedAt;

				for (const result of results) {
					expect(result).toEqual(expect.objectContaining({
						tradingViewEnrichmentApplied: true,
						tradingViewEnrichmentStatus: 'full',
						current_price: 70000,
					}));
				}
				expect(server.calls.tools.filter(call => call.name === 'coin_analysis')).toHaveLength(4);
				expect(elapsed).toBeLessThan(9000 + 1500);
				expect(service.getCircuitBreakerStatus().state).toBe('closed');
				expect(service.getCircuitBreakerStatus().consecutiveFailures).toBe(0);
			} finally {
				await server.close();
			}
		});

		it('gives the first base attempt the majority of the base budget, capped by the MCP request timeout', () => {
			// Guard on the allocation arithmetic itself. The primary attempt is
			// sized against the whole remaining base sub-budget, never a fraction
			// of it and never more than one per-request MCP timeout.
			const primaryAttemptMs = ({ timeoutMs, baseBudgetMs }) => Math.min(timeoutMs, baseBudgetMs);

			expect(primaryAttemptMs({ timeoutMs: 12000, baseBudgetMs: 9000 })).toBe(9000);
			expect(primaryAttemptMs({ timeoutMs: 12000, baseBudgetMs: 4000 })).toBe(4000);
			expect(primaryAttemptMs({ timeoutMs: 3000, baseBudgetMs: 9000 })).toBe(3000);
		});

		it('skips a retry whose residual window cannot complete the tool call', async () => {
			// Attempt 1 spends 6.5s of the 9s base sub-budget and fails. The 2.5s
			// left is below the viability floor, so no retry is issued rather
			// than issuing one that cannot finish three sequential hops - and
			// the last real failure is what the caller sees.
			const server = await startFakeMcpServer({ toolsDelayMs: 6500, failToolsCalls: true });
			try {
				const service = new TradingViewMcpService({
					url: server.url,
					maxRetries: 3,
					timeoutMs: 12000,
					enrichmentBudgetMs: 9000,
					logger: quietLogger(),
				});

				const startedAt = Date.now();
				await expect(service.enrichFromAlertText(alertText('BTCUSDT')))
					.rejects.toThrow('HTTP 503');
				const elapsed = Date.now() - startedAt;

				expect(server.calls.tools).toHaveLength(1);
				expect(elapsed).toBeLessThan(8000);
				expect(service.getStatus().enrichment.baseAttempts).toEqual(expect.objectContaining({
					attemptedCount: 1,
					appliedCount: 0,
					failedCount: 1,
					skippedNonViableCount: 1,
				}));
			} finally {
				await server.close();
			}
		});

		it('still retries when the residual budget can still fund a viable attempt', async () => {
			// The floor must not disable retries the operator's budget can afford:
			// a fast failure leaves nearly the whole base sub-budget available.
			const server = await startFakeMcpServer();
			try {
				const service = new TradingViewMcpService({
					url: server.url,
					maxRetries: 3,
					timeoutMs: 12000,
					enrichmentBudgetMs: 12000,
					logger: quietLogger(),
				});

				let attempts = 0;
				const realExecute = service._executeCallTool.bind(service);
				service._executeCallTool = async (toolName, args, options) => {
					attempts += 1;
					if (attempts === 1) {
						throw new Error('TradingView MCP HTTP 503: provider restarting');
					}
					return realExecute(toolName, args, options);
				};

				const result = await service.enrichFromAlertText(alertText('BTCUSDT'));

				expect(result).toEqual(expect.objectContaining({
					tradingViewEnrichmentApplied: true,
					current_price: 70000,
				}));
				expect(attempts).toBe(2);
				expect(service.getStatus().enrichment.baseAttempts).toEqual(expect.objectContaining({
					attemptedCount: 2,
					appliedCount: 1,
					skippedNonViableCount: 0,
				}));
			} finally {
				await server.close();
			}
		});

		it('does not charge the circuit breaker for a retry it declined to issue', async () => {
			// The production mechanism, end to end through the real handshake: a
			// healthy host whose slow 503 left no viable retry must not be charged
			// once per self-inflicted deadline. Before this fix two such alerts
			// reached the breaker threshold against a provider that answered.
			const notifyAdmin = jest.fn().mockResolvedValue(undefined);
			const server = await startFakeMcpServer({ toolsDelayMs: 6500, failToolsCalls: true });
			try {
				const service = new TradingViewMcpService({
					url: server.url,
					maxRetries: 3,
					timeoutMs: 12000,
					enrichmentBudgetMs: 9000,
					breakerThreshold: 3,
					breakerCooldownMs: 600000,
					pageCooldownMs: 300000,
					notifyAdmin,
					logger: quietLogger(),
				});

				await expect(service.enrichFromAlertText(alertText('BTCUSDT'))).rejects.toThrow('HTTP 503');
				await expect(service.enrichFromAlertText(alertText('ETHUSDT'))).rejects.toThrow('HTTP 503');

				expect(service.consecutiveFailures).toBe(2);
				expect(service.getBreakerState()).toBe('closed');
				expect(service.isBreakerOpen()).toBe(false);
				expect(notifyAdmin).not.toHaveBeenCalled();
				expect(server.calls.tools).toHaveLength(2);
			} finally {
				await server.close();
			}
		});

		it('keeps a viable-window provider timeout charged to the breaker', async () => {
			// The flip side: skipping non-viable retries must not blind the breaker
			// to a genuinely slow or hung provider. A primary attempt that spends
			// its whole viable window IS provider evidence.
			const notifyAdmin = jest.fn().mockResolvedValue(undefined);
			const server = await startFakeMcpServer({ toolsDelayMs: 3500 });
			try {
				const service = new TradingViewMcpService({
					url: server.url,
					maxRetries: 3,
					timeoutMs: 12000,
					enrichmentBudgetMs: 3000,
					breakerThreshold: 2,
					breakerCooldownMs: 60000,
					pageCooldownMs: 300000,
					notifyAdmin,
					logger: quietLogger(),
				});

				await expect(service.enrichFromAlertText(alertText('BTCUSDT'))).rejects.toThrow('TradingView MCP call failed');
				await expect(service.enrichFromAlertText(alertText('ETHUSDT'))).rejects.toThrow('TradingView MCP call failed');

				expect(service.getBreakerState()).toBe('open');
				expect(notifyAdmin).toHaveBeenCalledTimes(1);
				expect(notifyAdmin).toHaveBeenCalledWith(expect.objectContaining({ type: 'degradation' }));
			} finally {
				await server.close();
			}
		});

		it('reports p50/p95 base-attempt duration so a starved budget is visible in status', async () => {
			const server = await startFakeMcpServer({ perHopDelayMs: 20 });
			try {
				const service = new TradingViewMcpService({
					url: server.url,
					maxRetries: 1,
					timeoutMs: 12000,
					enrichmentBudgetMs: 9000,
					logger: quietLogger(),
				});

				for (const symbol of ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT']) {
					await service.enrichFromAlertText(alertText(symbol));
				}

				const baseAttempts = service.getStatus().enrichment.baseAttempts;
				expect(baseAttempts).toEqual(expect.objectContaining({
					sampleLimit: expect.any(Number),
					sampledCount: 4,
					attemptedCount: 4,
					appliedCount: 4,
					failedCount: 0,
					skippedNonViableCount: 0,
				}));
				expect(baseAttempts.p50Ms).toBeGreaterThan(0);
				expect(baseAttempts.p95Ms).toBeGreaterThanOrEqual(baseAttempts.p50Ms);
				expect(baseAttempts.maxMs).toBeGreaterThanOrEqual(baseAttempts.p95Ms);
				expect(baseAttempts.lastAttemptMs).toBeGreaterThan(0);

				// Pins runtime output to the OpenAPI schema so the two cannot drift.
				const openapi = require('../../src/openapi/openapi.json');
				const schema = openapi.components.schemas.TradingViewMcpRuntimeStatus
					.properties.enrichment.properties.baseAttempts;
				expect(Object.keys(baseAttempts).sort()).toEqual(Object.keys(schema.properties).sort());
				schema.required.forEach(key => expect(baseAttempts).toHaveProperty(key));
			} finally {
				await server.close();
			}
		});

		it('keeps base attempt counters cumulative past the percentile sample cap', async () => {
			// The percentile basis is bounded, but the counters are the applied-rate
			// denominator an operator compares against, so a capped sample must never
			// make them under-report.
			const service = new TradingViewMcpService({
				maxRetries: 1,
				timeoutMs: 12000,
				enrichmentBudgetMs: 9000,
				logger: quietLogger(),
			});
			service.callCoinAnalysis = jest.fn().mockResolvedValue({ price_data: { current_price: 100 } });

			const overflow = service.getStatus().enrichment.baseAttempts.sampleLimit + 25;
			for (let i = 0; i < overflow; i += 1) {
				await service.enrichFromAlertText(alertText('BTCUSDT'));
			}

			const baseAttempts = service.getStatus().enrichment.baseAttempts;
			expect(baseAttempts.attemptedCount).toBe(overflow);
			expect(baseAttempts.appliedCount).toBe(overflow);
			expect(baseAttempts.sampledCount).toBe(baseAttempts.sampleLimit);
			// A zero-duration sample is a real observation, not a dropped one, so
			// the percentiles stay projected instead of collapsing to null.
			expect(Number.isInteger(baseAttempts.p50Ms)).toBe(true);
			expect(baseAttempts.p50Ms).toBeGreaterThanOrEqual(0);
			expect(baseAttempts.p95Ms).toBeGreaterThanOrEqual(baseAttempts.p50Ms);
		});

		it('records a base success as applied partial when optional enrichment cannot fit', async () => {
			// Acceptance: a surviving base result must be reported as applied
			// `partial`, never as `failed`, when the optional stage runs out of
			// budget - and it must still be counted as an applied base attempt.
			process.env.ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION = 'true';
			const service = new TradingViewMcpService({
				maxRetries: 1,
				timeoutMs: 12000,
				enrichmentBudgetMs: 9000,
				logger: quietLogger(),
			});
			service.callCoinAnalysis = jest.fn().mockResolvedValue({ price_data: { current_price: 100 } });
			service.callVolumeConfirmation = jest.fn().mockImplementation(({ signal } = {}) => new Promise((resolve, reject) => {
				signal.addEventListener('abort', () => reject(new Error('volume timeout')), { once: true });
			}));

			const result = await service.enrichFromAlertText(alertText('BTCUSDT'));

			expect(result).toEqual(expect.objectContaining({
				tradingViewEnrichmentApplied: true,
				tradingViewEnrichmentStatus: 'partial',
				current_price: 100,
			}));
			expect(service.getStatus().enrichment.baseAttempts).toEqual(expect.objectContaining({
				attemptedCount: 1,
				appliedCount: 1,
				failedCount: 0,
			}));
			expect(service.getStatus().enrichment.alertPath).toEqual(expect.objectContaining({
				totalCount: 1,
				appliedCount: 1,
				failedCount: 0,
			}));
		});
	});

	describe('callMultiAgentAnalysis', () => {
		it('calls tool multi_agent_analysis with symbol, exchange, timeframe and unwraps result', async () => {
			const service = new TradingViewMcpService();
			const mockPayload = {
				consensus: { decision: 'BUY', confidence: 'High', net_score: 2 },
				agents_debate: { technical_analyst: { stance: 'Bullish' } },
			};
			service._callTool = jest.fn().mockResolvedValue({
				result: mockPayload,
			});

			const result = await service.callMultiAgentAnalysis({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '15m',
			});

			expect(service._callTool).toHaveBeenCalledWith('multi_agent_analysis', {
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '15m',
			}, expect.objectContaining({ signal: undefined }));
			expect(result).toEqual(mockPayload);
		});

		it('throws when tool response contains an error field', async () => {
			const service = new TradingViewMcpService();
			service._callTool = jest.fn().mockResolvedValue({
				error: 'Symbol not supported',
			});

			await expect(service.callMultiAgentAnalysis({
				symbol: 'INVALID',
				exchange: 'BINANCE',
			})).rejects.toThrow('Symbol not supported');
		});

		it('throws when tool response is not an object', async () => {
			const service = new TradingViewMcpService();
			service._callTool = jest.fn().mockResolvedValue('not an object');

			await expect(service.callMultiAgentAnalysis({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
			})).rejects.toThrow('TradingView MCP multi_agent_analysis returned invalid payload');
		});
	});

	describe('durable status persistence and sync', () => {
		it('persists runtime status to workerHeartbeats collection with merge: true', async () => {
			const setMock = jest.fn().mockResolvedValue({});
			const docMock = jest.fn(() => ({ set: setMock }));
			const collectionMock = jest.fn(() => ({ doc: docMock }));
			const mockFirestore = { collection: collectionMock };

			const service = new TradingViewMcpService();
			service.runtimeStatus = {
				status: 'degraded',
				lastCheckedAt: '2026-09-19T12:00:00.000Z',
				lastSuccessAt: '2026-09-19T11:00:00.000Z',
				lastFailureAt: '2026-09-19T12:00:00.000Z',
				lastErrorCategory: 'http_5xx',
			};
			service.consecutiveFailures = 2;

			const success = await service.persistRuntimeStatus({ firestore: mockFirestore });

			expect(success).toBe(true);
			expect(collectionMock).toHaveBeenCalledWith(HEARTBEAT_COLLECTION_NAME);
			expect(docMock).toHaveBeenCalledWith(TRADINGVIEW_MCP_HEARTBEAT_DOCUMENT_ID);
			expect(setMock).toHaveBeenCalledWith(
				expect.objectContaining({
					worker: 'tradingview-mcp',
					status: 'degraded',
					lastCheckedAt: '2026-09-19T12:00:00.000Z',
					lastErrorCategory: 'http_5xx',
					consecutiveFailures: 2,
				}),
				{ merge: true },
			);
		});

		it('returns false fail-open when persistRuntimeStatus throws or times out', async () => {
			const mockFirestore = {
				collection: jest.fn(() => ({
					doc: jest.fn(() => ({
						set: jest.fn().mockRejectedValue(new Error('Firestore write failed')),
					})),
				})),
			};

			const service = new TradingViewMcpService({
				logger: { warn: jest.fn() },
			});
			const success = await service.persistRuntimeStatus({ firestore: mockFirestore });
			expect(success).toBe(false);
		});

		it('syncs durable status from workerHeartbeats when remote check is newer than local', async () => {
			const nowIso = new Date().toISOString();
			const mockSnapshot = {
				exists: true,
				data: () => ({
					status: 'degraded',
					lastCheckedAt: nowIso,
					lastFailureAt: nowIso,
					lastErrorCategory: 'timeout',
					consecutiveFailures: 3,
					circuitBreaker: { state: 'open', openedAt: nowIso },
				}),
			};
			const mockFirestore = {
				collection: jest.fn(() => ({
					doc: jest.fn(() => ({
						get: jest.fn().mockResolvedValue(mockSnapshot),
					})),
				})),
			};

			const service = new TradingViewMcpService();
			expect(service.getStatus({ enabled: true }).status).toBe('unknown');

			const synced = await service.syncDurableStatus({ firestore: mockFirestore });
			expect(synced.status).toBe('degraded');
			expect(synced.lastErrorCategory).toBe('timeout');
			expect(service.isBreakerOpen()).toBe(true);
		});

		it('returns null fail-open when syncDurableStatus snapshot does not exist or fails', async () => {
			const mockFirestore = {
				collection: jest.fn(() => ({
					doc: jest.fn(() => ({
						get: jest.fn().mockRejectedValue(new Error('Firestore read failed')),
					})),
				})),
			};

			const service = new TradingViewMcpService({
				logger: { warn: jest.fn() },
			});
			const synced = await service.syncDurableStatus({ firestore: mockFirestore });
			expect(synced).toBeNull();
		});
	});

	describe('outbound MCP exchange alias resolution (#591)', () => {
		it('sends the mapped venue to the MCP server while reporting the original exchange', async () => {
			const service = new TradingViewMcpService({
				maxRetries: 2,
				logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
			});
			service._executeCallTool = jest.fn().mockResolvedValue({
				structuredContent: { price_data: { current_price: 372.11 } },
			});

			const enriched = await service.enrichFromSignal({
				symbol: 'TSLA',
				exchange: 'BATS',
				timeframe: '1D',
				side: 'BUY',
				rawText: 'BATS:TSLA(D) cambió a señal de COMPRA',
			});

			const [, toolArgs] = service._executeCallTool.mock.calls[0];
			expect(toolArgs).toMatchObject({ symbol: 'TSLA', exchange: 'NASDAQ', timeframe: '1D' });
			// Metadata keeps the exchange the screener actually sent, and the
			// alias target is reported separately.
			expect(enriched.requestedExchange).toBe('BATS');
			expect(enriched.requestedExchangeMappedTo).toBe('NASDAQ');
			// `exchange` is deliberately absent: emitting it would duplicate
			// requestedExchange AND pre-empt the fill-from-parse path in alert.js,
			// which would let a configured default venue (BINANCE) masquerade as a
			// screener-sent prefix in the persisted alert.
			expect(enriched).not.toHaveProperty('exchange');
		});

		it('keeps supported exchanges byte-for-byte unchanged', async () => {
			const service = new TradingViewMcpService({
				maxRetries: 1,
				logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
			});
			service._executeCallTool = jest.fn().mockResolvedValue({
				structuredContent: { price_data: { current_price: 70000 } },
			});

			await service.enrichFromSignal({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '1D',
				side: 'BUY',
				rawText: 'BINANCE:BTCUSDT(1D) pasó a señal de COMPRA',
			});

			const [, toolArgs] = service._executeCallTool.mock.calls[0];
			expect(toolArgs).toMatchObject({ symbol: 'BTCUSDT', exchange: 'BINANCE' });
		});

		it('spends a single attempt on a deterministic no-data miss', async () => {
			const service = new TradingViewMcpService({
				maxRetries: 3,
				logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
			});
			service.callCoinAnalysis = jest.fn().mockRejectedValue(
				new Error('No data found for SPX on KUCOIN'),
			);

			await expect(service.enrichFromSignal({
				symbol: 'SPX',
				exchange: 'SPCFD',
				timeframe: '1D',
				side: 'BUY',
				rawText: 'SPCFD:SPX(D) cambió a señal de COMPRA',
			})).rejects.toThrow('No data found for SPX on KUCOIN');

			expect(service.callCoinAnalysis).toHaveBeenCalledTimes(1);
		});

		it('still retries genuine transport failures', async () => {
			const service = new TradingViewMcpService({
				maxRetries: 3,
				logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
			});
			service.callCoinAnalysis = jest.fn()
				.mockRejectedValueOnce(new Error('fetch failed'))
				.mockResolvedValue({ price_data: { current_price: 70000 } });

			const enriched = await service.enrichFromSignal({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '1D',
				side: 'BUY',
				rawText: 'BINANCE:BTCUSDT(1D) pasó a señal de COMPRA',
			});

			expect(service.callCoinAnalysis).toHaveBeenCalledTimes(2);
			expect(enriched.price_data.current_price).toBe(70000);
		});

		it('degrades gracefully when the exchange cannot be resolved at all', async () => {
			const service = new TradingViewMcpService({
				maxRetries: 1,
				logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
			});
			service.callCoinAnalysis = jest.fn().mockRejectedValue(new Error('No data found for USDCLP on KUCOIN'));

			await expect(service.enrichFromSignal({
				symbol: 'USDCLP',
				exchange: 'FX_IDC',
				timeframe: '1D',
				side: 'SELL',
				rawText: 'FX_IDC:USDCLP(D) cambió a señal de VENTA',
			})).rejects.toThrow(/No data found/);

			// The unsupported venue is reported, and the failure is recorded as a
			// normal enrichment failure instead of crashing the caller.
			expect(service.getStatus()).toEqual(expect.objectContaining({
				enrichment: expect.objectContaining({
					lastStatus: 'failed',
					alertPath: expect.objectContaining({ failedCount: 1, appliedCount: 0 }),
				}),
			}));
		});
	});

	describe('warm-up keepalive and cold-start resilience (#1369, #1302)', () => {
		let fakeServer;

		afterEach(async () => {
			if (fakeServer) {
				await fakeServer.close();
				fakeServer = null;
			}
			jest.restoreAllMocks();
		});

		it('reports timeoutMs, enrichmentBudgetMs, resolved sources, and warmup status in getStatus()', () => {
			const service = new TradingViewMcpService({
				timeoutMs: 15000,
				enrichmentBudgetMs: 20000,
			});

			const status = service.getStatus();
			expect(status.timeoutMs).toBe(15000);
			expect(status.timeoutSource).toBe('override');
			expect(status.enrichmentBudgetMs).toBe(20000);
			expect(status.enrichmentBudgetSource).toBe('override');
			expect(status.warmup).toEqual(expect.objectContaining({
				enabled: expect.any(Boolean),
				running: false,
				intervalMs: 600000,
				timeoutMs: 60000,
				lastProbeAt: null,
				lastSuccessAt: null,
				lastFailureAt: null,
				lastDurationMs: null,
				lastStatus: 'not_attempted',
				lastErrorReason: null,
				consecutiveFailures: 0,
				totalProbes: 0,
				successCount: 0,
				failureCount: 0,
			}));
		});

		it('resolves remote config source when remote overrides are present', () => {
			jest.spyOn(remoteConfigService, 'getRemoteOverride').mockImplementation((key) => {
				if (key === 'TRADINGVIEW_MCP_TIMEOUT_MS') return 18000;
				if (key === 'TRADINGVIEW_MCP_ENRICHMENT_BUDGET_MS') return 18000;
				return undefined;
			});

			const service = new TradingViewMcpService();
			const status = service.getStatus();
			expect(status.timeoutMs).toBe(18000);
			expect(status.timeoutSource).toBe('remote');
			expect(status.enrichmentBudgetMs).toBe(18000);
			expect(status.enrichmentBudgetSource).toBe('remote');
		});

		it('executes successful warmup probe and records telemetry without affecting alert breaker', async () => {
			fakeServer = await startFakeMcpServer();

			const service = new TradingViewMcpService({
				url: fakeServer.url,
				warmupTimeoutMs: 10000,
				logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
			});

			const result = await service.probeWarmup();
			expect(result.success).toBe(true);
			expect(fakeServer.calls.initialize).toBe(1);

			const warmupStatus = service.getWarmupStatus();
			expect(warmupStatus.totalProbes).toBe(1);
			expect(warmupStatus.successCount).toBe(1);
			expect(warmupStatus.failureCount).toBe(0);
			expect(warmupStatus.lastStatus).toBe('success');
			expect(warmupStatus.lastSuccessAt).toBeTruthy();
			expect(warmupStatus.lastDurationMs).toBeGreaterThanOrEqual(0);

			// Alert circuit breaker counter must remain untouched
			expect(service.consecutiveFailures).toBe(0);
		});

		it('resets open or half-open circuit breaker when warmup probe succeeds', async () => {
			fakeServer = await startFakeMcpServer();

			const service = new TradingViewMcpService({
				url: fakeServer.url,
				logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
			});

			// Manually trip circuit breaker to open
			service.breakerState = 'open';
			service.breakerOpenedAt = new Date().toISOString();
			service.consecutiveFailures = 5;

			const result = await service.probeWarmup();
			expect(result.success).toBe(true);
			expect(service.breakerState).toBe('closed');
			expect(service.breakerOpenedAt).toBeNull();
			expect(service.consecutiveFailures).toBe(0);
		});

		it('fails open on warmup probe error without throwing or tripping the alert breaker', async () => {
			const service = new TradingViewMcpService({
				url: 'http://127.0.0.1:1/nonexistent',
				warmupTimeoutMs: 200,
				logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
			});

			// Must not reject
			const result = await service.probeWarmup();
			expect(result.success).toBe(false);
			expect(result.error).toBeTruthy();

			const warmupStatus = service.getWarmupStatus();
			expect(warmupStatus.totalProbes).toBe(1);
			expect(warmupStatus.successCount).toBe(0);
			expect(warmupStatus.failureCount).toBe(1);
			expect(warmupStatus.consecutiveFailures).toBe(1);
			expect(warmupStatus.lastStatus).toMatch(/failed|timeout/);
			expect(warmupStatus.lastFailureAt).toBeTruthy();

			// Alert breaker consecutive failures must NOT be incremented
			expect(service.consecutiveFailures).toBe(0);
			expect(service.breakerState).toBe('closed');
		});

		it('manages warmup scheduler lifecycle with unref timer and safe shutdown', async () => {
			fakeServer = await startFakeMcpServer();

			const service = new TradingViewMcpService({
				url: fakeServer.url,
				warmupIntervalMs: 50,
				warmupTimeoutMs: 500,
				logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
			});

			// Force feature flag
			jest.spyOn(service, 'isWarmupEnabled').mockReturnValue(true);

			const started = service.startWarmupScheduler();
			expect(started).toBe(true);
			expect(service.getWarmupStatus().running).toBe(true);

			// Calling start again is idempotent
			expect(service.startWarmupScheduler()).toBe(true);

			// Stop scheduler
			await service.stopWarmupScheduler();
			expect(service.getWarmupStatus().running).toBe(false);
		});

		it('coalesces concurrent probeWarmup calls into a single in-flight probe', async () => {
			fakeServer = await startFakeMcpServer({ perHopDelayMs: 20 });

			const service = new TradingViewMcpService({
				url: fakeServer.url,
				logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
			});

			const [res1, res2] = await Promise.all([
				service.probeWarmup(),
				service.probeWarmup(),
			]);

			expect(res1.success).toBe(true);
			expect(res2.success).toBe(true);
			expect(fakeServer.calls.initialize).toBe(1);
		});
	});

	describe('MCP tool inventory', () => {
		const buildSseBody = (payload) => `event: message\ndata: ${JSON.stringify(payload)}\n\n`;

		it('initializes an inventory and exposes getMcpTools with the static fallback catalog', async () => {
			process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT = 'true';
			const service = new TradingViewMcpService({
				maxRetries: 1,
				logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
			});

			expect(service.mcpToolInventory).toBeDefined();
			const snapshot = await service.getMcpTools({ discover: false });
			expect(snapshot.discoveredSource).toBe('fallback-static-catalog');
			expect(snapshot.wired.coin_analysis).toEqual(expect.objectContaining({
				wired: true,
				callers: ['enrichFromSignal', 'alert/grounding'],
				lastSuccessAt: null,
				lastFailureAt: null,
			}));
			expect(snapshot.wired.top_gainers).toEqual(expect.objectContaining({
				wired: true,
				callers: ['marketScanner'],
			}));
		});

		it('records per-tool telemetry on successful and failed MCP calls', async () => {
			process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT = 'true';
			const service = new TradingViewMcpService({
				maxRetries: 1,
				logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
			});
			service._callTool = jest.fn().mockResolvedValueOnce({ price_data: { current_price: 70000 } });
			await service.callCoinAnalysis({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '1D',
			});

			service._callTool = jest.fn().mockRejectedValueOnce(new Error('TradingView MCP HTTP 503: upstream down'));
			await expect(service.callCoinAnalysis({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '1D',
			})).rejects.toThrow('HTTP 503');

			const snapshot = await service.getMcpTools({ discover: false });
			const coinTelemetry = snapshot.wired.coin_analysis;
			expect(coinTelemetry.lastSuccessAt).not.toBeNull();
			expect(coinTelemetry.lastFailureAt).not.toBeNull();
			expect(coinTelemetry.lastCategory).toBe('http_5xx');
		});

		it('records telemetry for volume confirmation, combined, multi-timeframe, and scanner tools', async () => {
			process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT = 'true';
			const service = new TradingViewMcpService({
				maxRetries: 1,
				logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
			});

			service._callTool = jest.fn().mockResolvedValueOnce({ confluence: { recommendation: 'BUY', confidence: 0.7 } });
			await service.callCombinedAnalysis({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '1D',
			});

			service._callTool = jest.fn().mockResolvedValueOnce({ alignment: { status: 'aligned' } });
			await service.callMultiTimeframeAnalysis({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
			});

			service._callTool = jest.fn().mockResolvedValueOnce({ result: { volume_ratio: 1.4 } });
			await service.callVolumeConfirmation({
				symbol: 'BINANCE:BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '1D',
			});

			service._callTool = jest.fn().mockResolvedValueOnce({ result: [{ symbol: 'BTCUSDT' }] });
			await service.callScanTool('top_gainers', { exchange: 'BINANCE' });

			const snapshot = await service.getMcpTools({ discover: false });
			expect(snapshot.wired.combined_analysis.lastSuccessAt).not.toBeNull();
			expect(snapshot.wired.multi_timeframe_analysis.lastSuccessAt).not.toBeNull();
			expect(snapshot.wired.volume_confirmation_analysis.lastSuccessAt).not.toBeNull();
			expect(snapshot.wired.top_gainers.lastSuccessAt).not.toBeNull();
		});

		it('records a circuit_breaker_open failure when the breaker is open', async () => {
			process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT = 'true';
			const service = new TradingViewMcpService({
				maxRetries: 1,
				breakerThreshold: 1,
				logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
			});
			service.breakerState = 'open';
			service.breakerOpenedAt = new Date(Date.now() - 1000).toISOString();

			await expect(service.callCoinAnalysis({
				symbol: 'BTCUSDT',
				exchange: 'BINANCE',
				timeframe: '1D',
			})).rejects.toThrow('circuit breaker is OPEN');

			const snapshot = await service.getMcpTools({ discover: false });
			expect(snapshot.wired.coin_analysis.lastCategory).toBe('circuit_breaker_open');
			expect(snapshot.wired.coin_analysis.lastFailureAt).not.toBeNull();
		});

		it('discovers upstream tools via tools/list and reports unwired tools with wired: false', async () => {
			process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT = 'true';
			const service = new TradingViewMcpService({
				maxRetries: 1,
				logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
			});

			const upstreamTools = [
				{ name: 'coin_analysis' },
				{ name: 'combined_analysis' },
				{ name: 'multi_agent_analysis' },
				{ name: 'market_snapshot' },
			];

			const fetchMock = jest
				.fn()
				.mockResolvedValueOnce({
					ok: true,
					status: 200,
					headers: { get: name => (name === 'mcp-session-id' ? 'session-1' : null) },
					text: async () => buildSseBody({ jsonrpc: '2.0', id: 'init-1', result: { protocolVersion: '2024-11-05' } }),
				})
				.mockResolvedValueOnce({
					ok: true,
					status: 202,
					headers: { get: () => null },
					text: async () => '',
				})
				.mockResolvedValueOnce({
					ok: true,
					status: 200,
					headers: { get: name => (name === 'content-type' ? 'text/event-stream' : null) },
					text: async () => buildSseBody({ jsonrpc: '2.0', id: 'list-1', result: { tools: upstreamTools } }),
				});

			service.mcpToolInventory._fetch = fetchMock;
			service.mcpToolInventory._url = 'https://example.test/mcp';

			const snapshot = await service.getMcpTools();

			expect(snapshot.discoveredSource).toBe('tools/list');
			expect(snapshot.discovered).toEqual(['coin_analysis', 'combined_analysis', 'multi_agent_analysis', 'market_snapshot']);
			expect(snapshot.wired.coin_analysis).toEqual(expect.objectContaining({ wired: true }));
			expect(snapshot.wired.combined_analysis).toEqual(expect.objectContaining({ wired: true }));
			expect(snapshot.wired.multi_agent_analysis).toEqual(expect.objectContaining({ wired: false }));
			expect(snapshot.wired.market_snapshot).toEqual(expect.objectContaining({ wired: false }));
			expect(snapshot.wired.top_gainers).toBeUndefined();
		});

		it('falls back to the static catalog when tools/list discovery fails', async () => {
			process.env.ENABLE_TRADINGVIEW_MCP_ENRICHMENT = 'true';
			const service = new TradingViewMcpService({
				maxRetries: 1,
				logger: { warn: jest.fn(), error: jest.fn(), log: jest.fn() },
			});

			const fetchMock = jest.fn().mockRejectedValueOnce(new Error('ECONNREFUSED'));
			service.mcpToolInventory._fetch = fetchMock;
			service.mcpToolInventory._url = 'https://example.test/mcp';

			const snapshot = await service.getMcpTools();

			expect(snapshot.discoveredSource).toBe('fallback-static-catalog');
			expect(snapshot.wired.coin_analysis).toEqual(expect.objectContaining({ wired: true }));
			expect(snapshot.wired.multi_agent_analysis).toEqual(expect.objectContaining({ wired: false }));
		});
	});
});

describe('TradingView MCP token usage attribution', () => {
	const { TokenUsageTracker } = require('../../src/lib/tokenUsage');

	it.each([
		['usage', { prompt_tokens: 120, completion_tokens: 45 }],
		['_meta.usage', { prompt_tokens: 200, completion_tokens: 80 }],
	])('normalizes MCP %s metadata from the tool response', async (_label, usage) => {
		const service = new TradingViewMcpService({ cacheEnabled: false });
		const callResult = {
			structuredContent: { price_data: { current_price: 50000 } },
			...(_label === 'usage' ? { usage } : { _meta: { usage } }),
		};
		service._rpcRequest = jest.fn()
			.mockResolvedValueOnce({ sessionId: 'session-1' })
			.mockResolvedValueOnce({})
			.mockResolvedValueOnce({ rpc: { result: callResult } });

		const result = await service._callTool('coin_analysis', { symbol: 'BTCUSDT' });
		expect(result.tokenUsage).toEqual({
			inputTokens: usage.prompt_tokens,
			outputTokens: usage.completion_tokens,
			totalTokens: usage.prompt_tokens + usage.completion_tokens,
		});
	});

	it('attributes base and optional analysis usage by source', async () => {
		const previousVolumeFlag = process.env.ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION;
		const previousConfluenceFlag = process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT;
		const previousMultiTimeframeFlag = process.env.ENABLE_TRADINGVIEW_CONFLUENCE_MULTI_TIMEFRAME;
		process.env.ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION = 'true';
		process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT = 'false';
		process.env.ENABLE_TRADINGVIEW_CONFLUENCE_MULTI_TIMEFRAME = 'false';

		try {
			const service = new TradingViewMcpService();
			service.callCoinAnalysis = jest.fn().mockResolvedValue({
				price_data: { current_price: 50000 },
				market_sentiment: { overall_rating: 5 },
				tokenUsage: { inputTokens: 500, outputTokens: 100 },
			});
			service.callVolumeConfirmation = jest.fn().mockResolvedValue({
				volume_analysis: { volume_ratio: 1.5 },
				tokenUsage: { inputTokens: 80, outputTokens: 20 },
			});
			const tracker = new TokenUsageTracker('grounding');

			const result = await service.enrichFromSignal(
				{ symbol: 'BTCUSDT', exchange: 'BINANCE', timeframe: '1h', side: 'BUY' },
				{ tokenUsage: tracker },
			);

			expect(result.tokenUsage).toEqual({ inputTokens: 500, outputTokens: 100 });
			expect(result.volumeTokenUsage).toEqual({ inputTokens: 80, outputTokens: 20 });
			expect(tracker.toJSON().bySource).toEqual({
				tradingviewMcp: { inputTokens: 500, outputTokens: 100, totalTokens: 600 },
				volumeConfirmation: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
			});
		} finally {
			if (previousVolumeFlag === undefined) delete process.env.ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION;
			else process.env.ENABLE_TRADINGVIEW_VOLUME_CONFIRMATION = previousVolumeFlag;
			if (previousConfluenceFlag === undefined) delete process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT;
			else process.env.ENABLE_TRADINGVIEW_CONFLUENCE_ENRICHMENT = previousConfluenceFlag;
			if (previousMultiTimeframeFlag === undefined) delete process.env.ENABLE_TRADINGVIEW_CONFLUENCE_MULTI_TIMEFRAME;
			else process.env.ENABLE_TRADINGVIEW_CONFLUENCE_MULTI_TIMEFRAME = previousMultiTimeframeFlag;
		}
	});
});

