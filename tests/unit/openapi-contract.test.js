const fs = require('fs');
const path = require('path');
const SwaggerParser = require('@apidevtools/swagger-parser');
const Ajv2020 = require('ajv/dist/2020');
const MarkdownV2Formatter = require('../../src/services/notification/formatters/markdownV2Formatter');
const { getMountedApiOperations } = require('../helpers/api-operations');

const contractPath = path.join(__dirname, '../../src/openapi/openapi.json');

function getDocumentedApiOperations(contract) {
	return Object.entries(contract.paths)
		.flatMap(([routePath, pathItem]) => Object.keys(pathItem)
			.filter((key) => ['get', 'post', 'put', 'patch', 'delete'].includes(key))
			.map((method) => `${method.toUpperCase()} ${routePath}`))
		.filter((operation) => operation.includes(' /api/'))
		.sort();
}

describe('OpenAPI contract', () => {
	it('documents sanitized runtime validation errors for the six webhook routes', () => {
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const paths = [
			'/api/webhook/alert',
			'/api/webhook/message',
			'/api/webhook/expanded-analysis-alert',
			'/api/webhook/market-scanner-alert',
			'/api/webhook/volume-confirmation',
			'/api/webhook/symbol-analysis',
		];
		const issueSchema = contract.components.schemas.RequestValidationIssue;
		const errorSchema = contract.components.schemas.RequestValidationError;
		const response = contract.components.responses.WebhookRequestValidationError;

		expect(issueSchema.required).toEqual(['location', 'path', 'keyword']);
		expect(issueSchema.additionalProperties).toBe(false);
		expect(issueSchema.properties.location.enum).toEqual(['body', 'query', 'path']);
		expect(issueSchema.properties.keyword.description).toContain('contentType');
		expect(errorSchema.properties.code.const).toBe('VALIDATION_ERROR');
		const ajv = new Ajv2020({ strict: false });
		for (const [name, schema] of Object.entries(contract.components.schemas)) {
			ajv.addSchema(schema, `#/components/schemas/${name}`);
		}
		const validateError = ajv.compile(response.content['application/json'].schema);
		const safeExample = response.content['application/json'].examples.validationError.value;
		expect(validateError(safeExample)).toBe(true);
		expect(validateError({
			...safeExample,
			details: { ...safeExample.details, rawInput: 'sensitive-value' },
		})).toBe(false);
		expect(validateError({
			...safeExample,
			details: {
				errors: [{ ...safeExample.details.errors[0], message: 'sensitive-value' }],
			},
		})).toBe(false);
		expect(response.content['application/json'].examples.validationError.value.details.errors[0])
			.toEqual({ location: 'body', path: '/text', keyword: 'required' });

		for (const path of paths) {
			expect(contract.paths[path].post.responses['400'].$ref)
				.toBe('#/components/responses/WebhookRequestValidationError');
		}
	});

	it('documents the sandbox-only futures adapter with pinned sandbox constraints (issue #1605)', () => {
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const status = contract.components.schemas.FuturesSandboxStatus;
		expect(status).toBeDefined();
		expect(status.properties.host.enum).toEqual(['testnet.binancefuture.com']);
		expect(status.properties.baseUrl.enum).toEqual(['https://testnet.binancefuture.com']);
		expect(status.properties.product.enum).toEqual(['USDS_M_PERPETUAL']);
		expect(status.properties.leverage.enum).toEqual([1]);
		expect(contract.components.schemas.FuturesSandboxShortRequest.required).toEqual(expect.arrayContaining(['quantity', 'stopPrice']));
		expect(contract.components.schemas.FuturesSandboxProtection.properties.status.enum)
			.toEqual(expect.arrayContaining(['protected', 'unprotected', 'blocked']));
		expect(contract.components.schemas.FuturesSandboxPositionReport.properties.pnl.properties.realized).toBeDefined();
		for (const routePath of [
			'/api/trading/futures-sandbox/status', '/api/trading/futures-sandbox/position',
			'/api/trading/futures-sandbox/shorts', '/api/trading/futures-sandbox/protection',
			'/api/trading/futures-sandbox/reconciliation', '/api/trading/futures-sandbox/reconciliation/{reservationId}',
		]) {
			expect(contract.paths[routePath]).toBeDefined();
		}
		if (fs.existsSync(contractPath)) {
			const raw = fs.readFileSync(contractPath, 'utf8');
			expect(raw).not.toContain('fapi.binance.com');
		}
	});

	it('documents body-only auto-trade and the live occurrence identity', () => {
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const properties = contract.components.schemas.AlertRequest.properties;
		expect(properties.autoTrade.type).toBe('boolean');
		expect(properties.signalId).toMatchObject({ type: 'string', minLength: 1, maxLength: 128 });
		expect(contract.components.schemas.AutoTradeOutcome.properties.reason.enum)
			.toEqual(expect.arrayContaining(['ORDER_PENDING', 'SIGNAL_ID_REQUIRED', 'DURABLE_RESERVATION_UNAVAILABLE']));
	});

	it('documents optional request-level trader intent and independent outcome analytics', () => {
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const alertRequestProps = contract.components.schemas.AlertRequest.properties;
		const symbolAnalysisRequestProps = contract.components.schemas.SymbolAnalysisRequest.properties;
		const outcomesSummaryProps = contract.components.schemas.OutcomesSummary.properties;
		const traderIntentSchema = contract.components.schemas.TraderIntent;

		expect(alertRequestProps.traderIntent.$ref).toBe('#/components/schemas/TraderIntent');
		expect(symbolAnalysisRequestProps.traderIntent.$ref).toBe('#/components/schemas/TraderIntent');
		expect(traderIntentSchema.required).toEqual(['entry', 'horizon']);
		expect(traderIntentSchema.properties.horizon.enum).toEqual(['1h', '4h', '1D', '1W']);
		expect(traderIntentSchema.properties.side.enum).toEqual(['BUY', 'SELL']);
		expect(outcomesSummaryProps.byTraderPlan).toEqual(expect.objectContaining({
			type: 'object',
			required: ['samples', 'hitRatePercent', 'averageRMultiple'],
		}));
	});
	it('documents all decision-audit dispatch channel modes', () => {
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

		expect(contract.components.schemas.AlertDecision.properties.dispatch.properties.requestedChannelMode.enum)
			.toEqual(['explicit', 'symbol_route', 'broadcast']);
	});

	it('documents build info schema under components and references it from Status (issue #753)', () => {
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		expect(contract.components.schemas.Status.properties.build.$ref).toBe('#/components/schemas/BuildInfo');
		const buildSchema = contract.components.schemas.BuildInfo;
		expect(buildSchema).toBeDefined();
		expect(buildSchema.required).toEqual(expect.arrayContaining([
			'commit',
			'full',
			'repo',
			'environment',
			'startedAt',
			'uptimeSeconds',
		]));
	});

	it('documents sanitized per-provider enrichment audit outcomes', () => {
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const providers = contract.components.schemas.AlertDecision.properties.enrichment.properties.providers;

		expect(providers.additionalProperties).toBe(false);
		expect(providers.properties.gemini.properties.status.enum).toEqual(['full', 'partial', 'failed']);
		expect(providers.properties.tradingViewMcp.properties.status.enum).toEqual(['full', 'partial', 'failed']);
	});

	it('documents the concrete alert detail response including lastReplay', () => {
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const operation = contract.paths['/api/alerts/{alertId}'].get;

		expect(operation.responses['200'].$ref).toBe('#/components/responses/AlertDetailResult');
		expect(contract.components.responses.AlertDetailResult.content['application/json'].schema.$ref)
			.toBe('#/components/schemas/AlertDetail');
		expect(contract.components.schemas.AlertDetail.required).toEqual(
			expect.arrayContaining(['success', 'alert', 'lastReplay']),
		);
		expect(contract.components.schemas.AlertDetail.properties.alert.$ref).toBe('#/components/schemas/StoredAlert');
		expect(contract.components.schemas.AlertDetail.properties.lastReplay.oneOf).toEqual(expect.arrayContaining([
			{ $ref: '#/components/schemas/ReplayAttempt' },
			{ type: 'null' },
		]));
	});

	it('exists as the canonical JSON source', () => {
		expect(fs.existsSync(contractPath)).toBe(true);
	});

	it('documents stored alert sources as open strings', () => {
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const sourceParameter = contract.components.parameters.Source;
		const storedSource = contract.components.schemas.StoredAlert.properties.source;

		expect(sourceParameter.schema.enum).toBeUndefined();
		expect(sourceParameter.example).toBe('webhook-alert');
		expect(sourceParameter.description).toContain('Custom source values are also accepted as exact filters');
		expect(sourceParameter.description).toContain('/api/webhook/message');
		expect(storedSource.enum).toBeUndefined();
		expect(storedSource.description).toContain('webhook-message');
		expect(storedSource.description).toMatch(/custom source strings may also be stored/i);
	});

	it('documents per-symbol alert routing and symbol-scoped results', () => {
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const alertRequest = contract.components.schemas.AlertRequest;
		const symbolRoutes = alertRequest.properties.symbolRoutes;

		expect(symbolRoutes).toEqual(expect.objectContaining({
			type: 'object',
			minProperties: 1,
			propertyNames: expect.objectContaining({ type: 'string' }),
		}));
		expect(symbolRoutes.additionalProperties.required).toEqual(['channels']);
		expect(symbolRoutes.additionalProperties.properties.channels.items.enum)
			.toEqual(['telegram', 'whatsapp', 'discord']);
		expect(contract.components.schemas.DeliveryResult.properties.results.items.properties.symbol.type).toBe('string');
	});

	it('documents every mounted API operation without stale operations', () => {
		if (!fs.existsSync(contractPath)) return;
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

		expect(getDocumentedApiOperations(contract)).toEqual(getMountedApiOperations());
	});

	it('documents the request-timeout response on every API operation', () => {
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const missingTimeoutResponses = Object.entries(contract.paths)
			.filter(([routePath]) => routePath.startsWith('/api/'))
			.flatMap(([routePath, pathItem]) => Object.entries(pathItem)
				.filter(([method]) => ['get', 'post', 'put', 'patch', 'delete'].includes(method))
				.filter(([, operation]) => !operation.responses || !operation.responses['408'])
				.map(([method]) => `${method.toUpperCase()} ${routePath}`));

		expect(missingTimeoutResponses).toEqual([]);
	});

	it('is a valid OpenAPI document', async () => {
		if (!fs.existsSync(contractPath)) return;

		await expect(SwaggerParser.validate(contractPath)).resolves.toBeDefined();
	});

	it('requires the documented API-key schemes on every protected operation', () => {
		if (!fs.existsSync(contractPath)) return;
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const operations = Object.entries(contract.paths)
			.filter(([routePath]) => routePath.startsWith('/api/'))
			.flatMap(([path, pathItem]) => Object.entries(pathItem)
				.filter(([method]) => ['get', 'post', 'put', 'patch', 'delete'].includes(method))
				.map(([method, operation]) => ({ ...operation, method: method.toUpperCase(), path })))
			.filter((operation) => operation && operation.responses);

		const firebaseAdminOperations = new Set([
			'GET /api/alerts', 'GET /api/alerts/replays', 'GET /api/alerts/summary', 'GET /api/alerts/export',
			'GET /api/alerts/{alertId}', 'POST /api/alerts/{alertId}/replay',
			'POST /api/alerts/feedback', 'GET /api/alerts/feedback/summary',
			'POST /api/alerts/{alertId}/acknowledge', 'GET /api/alerts/{alertId}/acknowledgements/breakdown',
			'POST /api/alerts/batch/replay', 'POST /api/alerts/batch/export', 'POST /api/alerts/batch/delete',
			'GET /api/scanner-presets', 'POST /api/scanner-presets',
			'GET /api/scanner-presets/{id}', 'PUT /api/scanner-presets/{id}',
			'DELETE /api/scanner-presets/{id}', 'POST /api/scanner-presets/{id}/run',
			'GET /api/alert-subscribers', 'POST /api/alert-subscribers',
			'GET /api/alert-subscribers/{id}', 'PUT /api/alert-subscribers/{id}',
			'PATCH /api/alert-subscribers/{id}', 'DELETE /api/alert-subscribers/{id}',
			'POST /api/alert-subscribers/{id}/test',
			'POST /api/jobs/tradingview-analysis', 'GET /api/jobs', 'GET /api/jobs/{jobId}',
			'POST /api/jobs/{jobId}/cancel', 'POST /api/jobs/{jobId}/retry',
			'POST /api/jobs/{jobId}/retry-failed', 'GET /api/outcomes', 'GET /api/outcomes/changes', 'GET /api/watchlist/feed', 'GET /api/outcomes/summary', 'GET /api/outcomes/leaderboard', 'GET /api/outcomes/cooccurrence',
			'GET /api/outcomes/calibration', 'GET /api/outcomes/trend', 'GET /api/outcomes/export', 'GET /api/outcomes/{outcomeId}',
			'GET /api/portfolio/snapshot', 'GET /api/pretrade-check', 'POST /api/premarket',
			'GET /api/symbol-analyses', 'GET /api/symbol-analyses/summary',
			'GET /api/trading/binance/orders', 'GET /api/trading/binance/orders/open', 'GET /api/trading/binance/brackets', 'GET /api/trading/binance/orders/audit', 'POST /api/trading/binance/orders', 'DELETE /api/trading/binance/orders',
			'GET /api/trading/binance/pause', 'POST /api/trading/binance/pause', 'POST /api/trading/binance/resume',
			'GET /api/trading/futures-sandbox/status', 'GET /api/trading/futures-sandbox/position', 'POST /api/trading/futures-sandbox/shorts', 'DELETE /api/trading/futures-sandbox/shorts', 'POST /api/trading/futures-sandbox/protection', 'GET /api/trading/futures-sandbox/reconciliation', 'POST /api/trading/futures-sandbox/reconciliation/{reservationId}',
			'GET /api/trading/binance/reconciliation', 'GET /api/trading/binance/reconciliation/{reservationId}', 'POST /api/trading/binance/reconciliation/{reservationId}',
			'GET /api/trading/auto-trade/status/{signalId}', 'GET /api/trading/auto-trade/decisions',
			'GET /api/status', 'GET /api/capabilities', 'GET /api/enrollments', 'GET /api/metrics', 'GET /api/delivery-incidents',
			'POST /api/symbols/resolve', 'GET /api/symbols/aliases',
			'POST /api/trading/binance/orders/preview', 'GET /api/trading/binance/account/balances',
			'GET /api/trading/positions', 'GET /api/trading/pnl/summary', 'GET /api/trading/trades',
			'POST /api/news-monitor/pause', 'POST /api/news-monitor/resume', 'GET /api/news-monitor/status',
			'GET /api/news-monitor/summary', 'GET /api/news-monitor/analyses',
			'POST /api/admin/test-alert', 'GET /api/admin/events',
			'GET /api/preferences/{channel}/{chatId}', 'PUT /api/preferences/{channel}/{chatId}', 'DELETE /api/preferences/{channel}/{chatId}',
			'GET /api/selftest', 'POST /api/selftest/run',
			'POST /api/watchlist/decisions',
			'GET /api/ops/snooze', 'POST /api/ops/snooze', 'DELETE /api/ops/snooze',
			'GET /api/release-notes', 'GET /api/release-notes/{version}',
			'GET /api/chat-subscriptions', 'POST /api/chat-subscriptions', 'DELETE /api/chat-subscriptions', 'DELETE /api/chat-subscriptions/{subscriptionId}', 'GET /api/chat-subscriptions/status',
		]);

		const unauthenticatedOperations = new Set([
			'GET /api/public/status',
		]);
		const binanceTradingOperations = new Set([
			'GET /api/trading/binance/orders',
			'GET /api/trading/binance/orders/open',
			'GET /api/trading/binance/brackets',
			'GET /api/trading/binance/orders/audit',
			'POST /api/trading/binance/orders/preview',
			'GET /api/trading/binance/account/balances',
			'POST /api/trading/binance/orders',
			'DELETE /api/trading/binance/orders',
			'GET /api/trading/binance/pause',
			'POST /api/trading/binance/pause',
			'POST /api/trading/binance/resume',
			'GET /api/trading/binance/reconciliation',
			'GET /api/trading/binance/reconciliation/{reservationId}',
			'POST /api/trading/binance/reconciliation/{reservationId}',
			'POST /api/watchlist/decisions',
		]);

		// Public operations opt out of API-key auth by declaring `security: []`.
		const publicOperations = new Set([
			'GET /api/banner',
		]);
		const outcomeChangesOperations = new Set([
			'GET /api/outcomes/changes',
		]);
		const watchlistFeedOperations = new Set([
			'GET /api/watchlist/feed',
		]);

		for (const operation of operations) {
			const operationKey = `${operation.method || 'UNKNOWN'} ${operation.path || ''}`;
			if (unauthenticatedOperations.has(operationKey)) {
				expect(operation.security).toBeUndefined();
				continue;
			}
			const expected = publicOperations.has(operationKey) ? [] : [{ ApiKeyHeader: [] }, { ApiKeyQuery: [] }];
			if (binanceTradingOperations.has(operationKey)) {
				expected.unshift({ BinanceTradingApiKeyHeader: [] }, { AdminApiKeyHeader: [] });
			} else if (outcomeChangesOperations.has(operationKey)) {
				expected.unshift({ OutcomeChangesApiKeyHeader: [] }, { AdminApiKeyHeader: [] });
			} else if (watchlistFeedOperations.has(operationKey)) {
				expected.unshift({ WatchlistFeedApiKeyHeader: [] }, { AdminApiKeyHeader: [] });
			} else if (firebaseAdminOperations.has(operationKey)) {
				expected.unshift({ AdminApiKeyHeader: [] });
			}
			if (firebaseAdminOperations.has(operationKey)) expected.push({ FirebaseBearerAuth: [] });
			expect(operation.security).toEqual(expected);
		}
	});

	it('documents dedicated admin and Binance API keys as header-only credentials', () => {
		if (!fs.existsSync(contractPath)) return;
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

		expect(contract.components.securitySchemes.AdminApiKeyHeader).toEqual(expect.objectContaining({
			type: 'apiKey',
			in: 'header',
			name: 'x-api-key',
		}));
		expect(contract.components.securitySchemes.BinanceTradingApiKeyHeader).toEqual(expect.objectContaining({
			type: 'apiKey',
			in: 'header',
			name: 'x-api-key',
		}));
	});

	it('marks Firebase-backed admin operations with viewer or operator roles', () => {
		if (!fs.existsSync(contractPath)) return;
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const expectedRoles = {
			'GET /api/status': 'admin.viewer',
			'GET /api/metrics': 'admin.viewer',
			'GET /api/delivery-incidents': 'admin.viewer',
			'GET /api/outcomes': 'admin.viewer',
			'GET /api/outcomes/changes': 'admin.viewer',
			'GET /api/watchlist/feed': 'admin.viewer',
			'GET /api/outcomes/summary': 'admin.viewer',
			'GET /api/outcomes/leaderboard': 'admin.viewer',
			'GET /api/outcomes/cooccurrence': 'admin.viewer',
			'GET /api/pretrade-check': 'admin.viewer',
			'GET /api/portfolio/snapshot': 'admin.viewer',
			'GET /api/outcomes/calibration': 'admin.viewer',
			'GET /api/outcomes/trend': 'admin.viewer',
			'GET /api/outcomes/export': 'admin.viewer',
			'GET /api/outcomes/{outcomeId}': 'admin.viewer',
			'GET /api/symbol-analyses': 'admin.viewer',
			'GET /api/symbol-analyses/summary': 'admin.viewer',
			'GET /api/trading/binance/orders': 'admin.viewer',
			'GET /api/trading/binance/orders/open': 'admin.viewer',
			'GET /api/trading/binance/brackets': 'admin.viewer',
			'GET /api/trading/binance/orders/audit': 'admin.viewer',
			'POST /api/trading/binance/orders/preview': 'admin.viewer',
			'GET /api/trading/binance/account/balances': 'admin.viewer',
			'GET /api/trading/auto-trade/status/{signalId}': 'admin.viewer',
			'GET /api/trading/auto-trade/decisions': 'admin.viewer',
			'GET /api/trading/positions': 'admin.viewer',
			'GET /api/trading/pnl/summary': 'admin.viewer',
			'GET /api/trading/trades': 'admin.viewer',
			'POST /api/trading/binance/orders': 'admin.operator',
			'DELETE /api/trading/binance/orders': 'admin.operator',
			'GET /api/trading/binance/pause': 'admin.viewer',
			'POST /api/trading/binance/pause': 'admin.operator',
			'POST /api/trading/binance/resume': 'admin.operator',
			'GET /api/alerts': 'admin.viewer',
			'GET /api/jobs': 'admin.viewer',
			'POST /api/alerts/{alertId}/replay': 'admin.operator',
			'POST /api/alerts/batch/replay': 'admin.operator',
			'POST /api/alerts/batch/export': 'admin.viewer',
			'POST /api/alerts/batch/delete': 'admin.operator',
			'POST /api/scanner-presets': 'admin.operator',
			'GET /api/alert-subscribers': 'admin.viewer',
			'POST /api/alert-subscribers': 'admin.operator',
			'GET /api/alert-subscribers/{id}': 'admin.viewer',
			'PUT /api/alert-subscribers/{id}': 'admin.operator',
			'PATCH /api/alert-subscribers/{id}': 'admin.operator',
			'DELETE /api/alert-subscribers/{id}': 'admin.operator',
			'POST /api/alert-subscribers/{id}/test': 'admin.operator',
			'POST /api/jobs/{jobId}/cancel': 'admin.operator',
			'POST /api/news-monitor/pause': 'admin.operator',
			'POST /api/news-monitor/resume': 'admin.operator',
			'GET /api/news-monitor/status': 'admin.viewer',
			'GET /api/news-monitor/summary': 'admin.viewer',
			'GET /api/news-monitor/analyses': 'admin.viewer',
			'POST /api/admin/test-alert': 'admin.operator',
			'GET /api/admin/events': 'admin.viewer',
			'GET /api/release-notes': 'admin.viewer',
			'GET /api/release-notes/{version}': 'admin.viewer',
			'GET /api/preferences/{channel}/{chatId}': 'admin.viewer',
			'PUT /api/preferences/{channel}/{chatId}': 'admin.operator',
			'DELETE /api/preferences/{channel}/{chatId}': 'admin.operator',
			'GET /api/selftest': 'admin.viewer',
			'POST /api/selftest/run': 'admin.operator',
			'POST /api/watchlist/decisions': 'admin.viewer',
			'GET /api/chat-subscriptions': 'admin.viewer',
			'POST /api/chat-subscriptions': 'admin.operator',
			'DELETE /api/chat-subscriptions': 'admin.operator',
			'DELETE /api/chat-subscriptions/{subscriptionId}': 'admin.operator',
			'GET /api/chat-subscriptions/status': 'admin.viewer',
		};

		for (const [key, role] of Object.entries(expectedRoles)) {
			const [method, path] = key.split(' ');
			expect(contract.paths[path][method.toLowerCase()]['x-admin-role']).toBe(role);
		}
	});

	it('keeps the shared analysis response generic outside news-monitor', () => {
		if (!fs.existsSync(contractPath)) return;
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

		expect(contract.components.responses.AnalysisResult.content['application/json'].schema).toEqual({
			$ref: '#/components/schemas/JsonObject',
		});
		expect(contract.paths['/api/news-monitor'].get.responses['200']).toEqual({
			$ref: '#/components/responses/NewsMonitorAnalysisResult',
		});
		expect(contract.paths['/api/news-monitor'].post.responses['200']).toEqual({
			$ref: '#/components/responses/NewsMonitorAnalysisResult',
		});
	});

	it('documents the summary shadow metrics object and no-measurements string forms', () => {
		if (!fs.existsSync(contractPath)) return;
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const shadowModeMetrics = contract.components.schemas.AlertSummary.properties.shadowModeMetrics;

		expect(shadowModeMetrics.$ref).toBe('#/components/schemas/ShadowModeMetrics');
		expect(shadowModeMetrics.description).toContain('hitRatePercent');
		expect(shadowModeMetrics.description).toContain('targetHitRatePercent');
		expect(shadowModeMetrics.description).toContain('expectancyR');

		const shadowModeMetricsSchema = contract.components.schemas.ShadowModeMetrics;
		expect(shadowModeMetricsSchema.oneOf).toEqual(expect.arrayContaining([
			{
				type: 'string',
				enum: ['No measurements found'],
			},
			{ $ref: '#/components/schemas/OutcomesSummary' },
		]));
	});

	it('keeps the availability flag required only on the direct outcomes summary response', () => {
		if (!fs.existsSync(contractPath)) return;
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const outcomesSummary = contract.components.schemas.OutcomesSummary;
		const directSummary = contract.components.responses.OutcomesSummaryResult
			.content['application/json'].schema.properties.summary;

		expect(outcomesSummary.properties).toHaveProperty('available');
		expect(outcomesSummary.required).not.toContain('available');
		expect(directSummary.allOf).toEqual(expect.arrayContaining([
			{ $ref: '#/components/schemas/OutcomesSummary' },
			{ type: 'object', required: ['available'] },
		]));
	});

	it('documents the X-Shadow-Mode-Metrics header on GET /api/alerts/export', () => {
		if (!fs.existsSync(contractPath)) return;
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const exportResponse = contract.paths['/api/alerts/export'].get.responses['200'];

		expect(exportResponse.headers).toBeDefined();
		expect(exportResponse.headers['X-Shadow-Mode-Metrics']).toEqual({
			description: expect.stringContaining('SignalOutcomeService.getMetricsSummary'),
			schema: { type: 'string' },
		});
	});

	it('documents generic-message idempotency key locations and replay conflicts', () => {
		if (!fs.existsSync(contractPath)) return;
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const operation = contract.paths['/api/webhook/message'].post;

		expect(operation.parameters).toEqual(expect.arrayContaining([
			{ $ref: '#/components/parameters/IdempotencyKeyHeader' },
			{ $ref: '#/components/parameters/IdempotencyKeyQueryCamel' },
			{ $ref: '#/components/parameters/IdempotencyKeyQuerySnake' },
			{ $ref: '#/components/parameters/XRequestIdHeader' },
		]));
		expect(operation.responses['200']).toEqual({
			$ref: '#/components/responses/MessageDeliveryResult',
		});
		expect(operation.responses['409']).toEqual({
			$ref: '#/components/responses/MessageIdempotencyConflict',
		});
		expect(contract.components.schemas.MessageRequest.properties.idempotencyKey).toBeDefined();
		expect(contract.components.schemas.MessageRequest.properties.idempotency_key).toBeDefined();
		expect(contract.components.responses.MessageDeliveryResult.content['application/json'].examples.replay.value)
			.toMatchObject({ success: true, idempotencyReplayed: true });
		expect(contract.components.responses.MessageDeliveryResult.content['application/json'].examples.replay.value.requestId)
			.toEqual(expect.any(String));
		expect(contract.components.responses.MessageDeliveryResult.content['application/json'].examples.success.value.requestId)
			.toEqual(expect.any(String));
		expect(contract.components.responses.IdempotencyConflict.description)
			.toBe('The idempotency key was reused with a different request fingerprint');
		expect(contract.components.responses.MessageIdempotencyConflict.content['application/json'].example).toEqual({
			error: 'Idempotency key was reused with a different payload',
			code: 'IDEMPOTENCY_CONFLICT',
		});
	});

	it('documents the generic-message dry-run preview contract (issue #876)', () => {
		if (!fs.existsSync(contractPath)) return;
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const operation = contract.paths['/api/webhook/message'].post;

		expect(operation.parameters).toEqual(expect.arrayContaining([
			{ $ref: '#/components/parameters/MessageDryRun' },
		]));
		expect(contract.components.parameters.MessageDryRun.name).toBe('dryRun');
		expect(contract.components.parameters.MessageDryRun.in).toBe('query');
		expect(contract.components.parameters.MessageDryRun.schema.type).toBe('boolean');
		expect(contract.components.parameters.MessageDryRun.description).toContain('no idempotency key is reserved');

		expect(contract.components.schemas.MessageRequest.properties.dryRun.type).toBe('boolean');
		expect(contract.components.schemas.MessageRequest.properties.dryRun.description).toContain('400 INVALID_REQUEST');

		// A dry run must never advertise the Discord webhook credential, so the
		// preview schema documents a presence flag rather than the URL.
		const routingProperties = contract.components.schemas.MessageDryRunRouting.properties;
		expect(routingProperties.discordWebhookUrlProvided.type).toBe('boolean');
		expect(routingProperties.discordWebhookUrl).toBeUndefined();
		expect(contract.components.schemas.MessageDryRunPayload.required).toEqual(['text']);

		const responseProperties = contract.components.responses.MessageDeliveryResult
			.content['application/json'].schema.allOf[1].properties;
		for (const field of ['dryRun', 'broadcast', 'requestedChannels', 'deliveredChannels', 'payload', 'routing']) {
			expect(responseProperties[field]).toBeDefined();
		}

		const dryRunExample = contract.components.responses.MessageDeliveryResult
			.content['application/json'].examples.dryRun.value;
		expect(dryRunExample).toMatchObject({ success: true, dryRun: true, deliveredChannels: [] });
		expect(dryRunExample.requestId).toEqual(expect.any(String));
		expect(dryRunExample.payload.text).toEqual(expect.any(String));
		expect(dryRunExample.routing.discordWebhookUrlProvided).toBe(true);
		expect(Object.keys(dryRunExample.routing)).not.toContain('discordWebhookUrl');
	});

	it('aligns symbol analysis schema with runtime normalization', () => {
		if (!fs.existsSync(contractPath)) return;
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const schema = contract.components.schemas.SymbolAnalysisRequest;

		expect(schema.properties.symbol.pattern).toBe('^[A-Za-z0-9_]+:[A-Za-z0-9._-]+$');
		expect(schema.properties.timeframe).not.toHaveProperty('default');
		expect(schema.description).toContain('TRADINGVIEW_MCP_DEFAULT_TIMEFRAME');
		expect(schema.properties.timeframe.enum).toEqual(expect.arrayContaining(['60', '240', 'D', 'W', 'M']));
		expect(schema.properties).toHaveProperty('analysis_mode');
		expect(schema.properties).toHaveProperty('include_multi_timeframe');
	});

	it('documents idempotency conflicts for header-backed alert operations', () => {
		if (!fs.existsSync(contractPath)) return;
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const expectedResponses = {
			'/api/webhook/alert': 'IdempotencyConflict',
			'/api/webhook/expanded-analysis-alert': 'IdempotencyConflict',
			'/api/webhook/market-scanner-alert': 'IdempotencyConflict',
			'/api/alerts/{alertId}/replay': 'IdempotencyConflict',
		};

		for (const [routePath, responseName] of Object.entries(expectedResponses)) {
			expect(contract.paths[routePath].post.responses['409']).toEqual({
				$ref: `#/components/responses/${responseName}`,
			});
		}
	});

	it('documents current_price and price_data in the enrichedData schema', () => {
		if (!fs.existsSync(contractPath)) return;
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const enrichedData = contract.components.schemas.DeliveryResult.properties.payload.properties.enrichedData;

		expect(enrichedData.properties.current_price.type).toEqual(['number', 'null']);
		expect(enrichedData.properties.price_data).toMatchObject({
			type: ['object', 'null'],
			additionalProperties: true,
		});
	});

	it('declares suppressedRepeat in the alert delivery response schema', () => {
		if (!fs.existsSync(contractPath)) return;
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		expect(contract.components.schemas.DeliveryResult.properties.suppressedRepeat).toEqual({
			type: 'boolean',
			description: 'True when this alert was persisted without channel delivery because it repeated a recent signal.',
		});
	});

	describe('Job schema alignment with JobService runtime', () => {
		// The runtime terminal statuses are defined in JobService as:
		// TERMINAL_JOB_STATUSES = new Set(['completed', 'failed', 'cancelled', 'timed_out'])
		// The full status lifecycle also includes 'pending' and 'processing'.
		const RUNTIME_TERMINAL_STATUSES = ['completed', 'failed', 'cancelled', 'timed_out'];
		const RUNTIME_ALL_STATUSES = ['pending', 'processing', ...RUNTIME_TERMINAL_STATUSES];

		// The valid callbackEvents accepted by JobService runtime validation:
		// validEvents = new Set(['completed', 'failed', 'cancelled', 'timed_out', 'processing'])
		const RUNTIME_CALLBACK_EVENTS = ['completed', 'failed', 'cancelled', 'timed_out', 'processing'];

		it('Job.status enum matches the runtime status set exactly (no missing or extra values)', () => {
			if (!fs.existsSync(contractPath)) return;
			const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

			const jobStatusEnum = contract.components.schemas.Job.properties.status.enum;
			expect([...jobStatusEnum].sort()).toEqual([...RUNTIME_ALL_STATUSES].sort());
		});

		it('Job.status enum does not contain stale "canceled" (American spelling)', () => {
			if (!fs.existsSync(contractPath)) return;
			const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

			const jobStatusEnum = contract.components.schemas.Job.properties.status.enum;
			expect(jobStatusEnum).not.toContain('canceled');
		});

		it('Job.status enum contains "cancelled" (British spelling) and "timed_out"', () => {
			if (!fs.existsSync(contractPath)) return;
			const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

			const jobStatusEnum = contract.components.schemas.Job.properties.status.enum;
			expect(jobStatusEnum).toContain('cancelled');
			expect(jobStatusEnum).toContain('timed_out');
		});

		it('CallbackFields schema documents callbackUrl, callbackSecret, callbackEvents, and timeoutMs', () => {
			if (!fs.existsSync(contractPath)) return;
			const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

			const callbackFields = contract.components.schemas.CallbackFields;
			expect(callbackFields).toBeDefined();
			expect(callbackFields.properties).toHaveProperty('callbackUrl');
			expect(callbackFields.properties).toHaveProperty('callbackSecret');
			expect(callbackFields.properties).toHaveProperty('callbackEvents');
			expect(callbackFields.properties).toHaveProperty('timeoutMs');
			expect(callbackFields.description).toContain('x-callback-delivery-id');
			expect(callbackFields.description).toContain('raw JSON body');
		});

		it('CallbackFields and callbackSecret schema document HMAC signature header and state raw secret is not transmitted', () => {
			if (!fs.existsSync(contractPath)) return;
			const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

			const callbackFields = contract.components.schemas.CallbackFields;
			expect(callbackFields.description).toContain('x-callback-signature');
			expect(callbackFields.description).toContain('HMAC-SHA256');
			expect(callbackFields.description).toContain('The secret itself is never transmitted');
			expect(callbackFields.properties.callbackSecret.description).toContain('x-callback-signature');
			expect(callbackFields.properties.callbackSecret.description).toContain('never transmitted');
		});

		it('CallbackFields description header names match JobService runtime callback headers without stale X-Callback-Secret claims', () => {
			if (!fs.existsSync(contractPath)) return;
			const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

			const desc = contract.components.schemas.CallbackFields.description;
			const requiredHeaders = [
				'x-callback-timestamp',
				'x-callback-event',
				'x-callback-delivery-id',
				'x-callback-signature',
			];
			for (const header of requiredHeaders) {
				expect(desc).toContain(header);
			}
			expect(desc).not.toContain('X-Callback-Secret');
		});

		it('callbackEvents enum in CallbackFields matches runtime validEvents exactly', () => {
			if (!fs.existsSync(contractPath)) return;
			const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

			const callbackEventsEnum = contract.components.schemas.CallbackFields.properties.callbackEvents.items.enum;
			expect([...callbackEventsEnum].sort()).toEqual([...RUNTIME_CALLBACK_EVENTS].sort());
		});

		it('TradingViewJobRequest references CallbackFields for both expanded-analysis and market-scanner variants', () => {
			if (!fs.existsSync(contractPath)) return;
			const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

			const jobRequestSchema = contract.components.schemas.TradingViewJobRequest;

			// Both oneOf variants must include the CallbackFields allOf reference
			for (const variant of jobRequestSchema.oneOf) {
				const hasCallbackRef = variant.allOf.some(
					(entry) => entry.$ref === '#/components/schemas/CallbackFields',
				);
				expect(hasCallbackRef).toBe(true);
			}
		});

		it('timeoutMs in CallbackFields has correct minimum, maximum, and default', () => {
			if (!fs.existsSync(contractPath)) return;
			const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

			const timeoutMs = contract.components.schemas.CallbackFields.properties.timeoutMs;
			expect(timeoutMs.minimum).toBe(1);
			expect(timeoutMs.maximum).toBe(600000); // 10 minutes hard cap
			expect(timeoutMs.default).toBe(300000); // 5 minutes default
		});

		it('documents NotificationRedriveDependency schema and references it under Status dependencies', () => {
			if (!fs.existsSync(contractPath)) return;
			const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

			const redriveRef = contract.components.schemas.Status.properties.dependencies.properties.notificationRedrive;
			expect(redriveRef).toEqual({
				$ref: '#/components/schemas/NotificationRedriveDependency',
			});

			const redriveSchema = contract.components.schemas.NotificationRedriveDependency;
			expect(redriveSchema).toBeDefined();
			expect(redriveSchema.type).toBe('object');
			expect(redriveSchema.required).toEqual(
				expect.arrayContaining([
					'enabled',
					'configured',
					'ready',
					'status',
					'role',
					'workerRole',
					'running',
					'lastSweepResult',
				]),
			);

			const statusExample = contract.components.responses.StatusResult.content['application/json'].example;
			expect(statusExample.dependencies.notificationRedrive.maxAgeMs).toBe(3600000);
			expect(redriveSchema.properties.zeroChannelBroadcasts.description)
				.toContain('dropped because no notification channels were enabled');
		});

		it('documents NewsMonitorDedupDependency and NewsMonitorCacheSize under Status dependencies', () => {
			if (!fs.existsSync(contractPath)) return;
			const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

			const dedupRef = contract.components.schemas.Status.properties.dependencies.properties.newsMonitorDedup;
			expect(dedupRef).toEqual({
				$ref: '#/components/schemas/NewsMonitorDedupDependency',
			});

			const dedupSchema = contract.components.schemas.NewsMonitorDedupDependency;
			expect(dedupSchema).toBeDefined();
			expect(dedupSchema.type).toBe('object');
			expect(dedupSchema.required).toEqual(
				expect.arrayContaining([
					'enabled',
					'configured',
					'ready',
					'status',
					'mode',
					'backend',
					'cacheSize',
				]),
			);

			const cacheSizeSchema = contract.components.schemas.NewsMonitorCacheSize;
			expect(cacheSizeSchema).toBeDefined();
			expect(cacheSizeSchema.type).toBe('object');
			expect(cacheSizeSchema.required).toEqual(
				expect.arrayContaining([
					'entries',
					'maxEntries',
					'evictionCount',
					'deliveryLocks',
					'deliveryLockMaxEntries',
					'deliveryLockEvictionCount',
					'urlShortenerCache',
					'urlShortenerServiceFailures',
				]),
			);

			const statusExample = contract.components.responses.StatusResult.content['application/json'].example;
			expect(statusExample.dependencies.newsMonitorDedup).toBeDefined();
			expect(statusExample.dependencies.newsMonitorDedup.cacheSize.maxEntries).toBe(5000);
			expect(statusExample.dependencies.newsMonitorDedup.cacheSize.deliveryLockMaxEntries).toBe(1000);
			expect(contract.components.schemas.Status.description).toContain('dependencies.newsMonitorDedup reports');
		});

		it('documents TokenCostBudgetDependency schema and references it under Status dependencies', () => {
			if (!fs.existsSync(contractPath)) return;
			const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

			const budgetRef = contract.components.schemas.Status.properties.dependencies.properties.tokenCostBudget;
			expect(budgetRef).toEqual({
				$ref: '#/components/schemas/TokenCostBudgetDependency',
			});

			const budgetSchema = contract.components.schemas.TokenCostBudgetDependency;
			expect(budgetSchema).toBeDefined();
			expect(budgetSchema.type).toBe('object');
			expect(budgetSchema.required).toEqual(
				expect.arrayContaining([
					'enabled',
					'configured',
					'ready',
					'status',
					'dailySpendUsd',
					'budgetUsd',
					'utilizationPct',
					'alertsSent',
					'lastResetAt',
				]),
			);

			const statusExample = contract.components.responses.StatusResult.content['application/json'].example;
			expect(statusExample.dependencies.tokenCostBudget).toBeDefined();
			expect(statusExample.dependencies.tokenCostBudget.budgetUsd).toBe(5);
			expect(statusExample.featureFlags.tokenCostBudget).toBe(false);
		});

		// Issue #1118: `binanceOrderAudit` was returned by the handler but declared
		// in neither the spec nor a Postman example, so the generic drift test above
		// had nothing to compare. Pinning the name keeps a future removal from
		// passing silently on both surfaces at once.
		it('documents BinanceOrderAuditDependency and exposes the audit flag in the Status contract', () => {
			if (!fs.existsSync(contractPath)) return;
			const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

			expect(contract.components.schemas.Status.properties.dependencies.properties.binanceOrderAudit)
				.toEqual({ $ref: '#/components/schemas/BinanceOrderAuditDependency' });

			const auditSchema = contract.components.schemas.BinanceOrderAuditDependency;
			expect(auditSchema.type).toBe('object');
			expect(auditSchema.additionalProperties).toBe(false);
			expect(auditSchema.required).toEqual([
				'enabled',
				'configured',
				'ready',
				'status',
				'collection',
				'retentionDays',
			]);
			expect(auditSchema.properties.status.enum).toEqual(['ready', 'misconfigured', 'disabled']);
			expect(auditSchema.properties.retentionDays).toEqual(expect.objectContaining({
				type: 'integer',
				minimum: 1,
				maximum: 365,
			}));

			expect(contract.components.schemas.Status.description).toContain('featureFlags.binanceOrderAudit reports ENABLE_BINANCE_ORDER_AUDIT');

			const statusExample = contract.components.responses.StatusResult.content['application/json'].example;
			expect(statusExample.featureFlags.binanceOrderAudit).toBe(false);
			expect(statusExample.dependencies.binanceOrderAudit).toEqual({
				enabled: false,
				configured: true,
				ready: false,
				status: 'disabled',
				collection: 'binanceOrderAudit',
				retentionDays: 30,
			});
		});
	});

	it('documents BinanceMarginDependency and exposes the margin simulator flag in the Status contract (#1604)', () => {
		if (!fs.existsSync(contractPath)) return;
		const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

		expect(contract.components.schemas.Status.properties.dependencies.properties.binanceMargin)
			.toEqual({ $ref: '#/components/schemas/BinanceMarginDependency' });

		const marginSchema = contract.components.schemas.BinanceMarginDependency;
		expect(marginSchema.type).toBe('object');
		expect(marginSchema.additionalProperties).toBe(false);
		expect(marginSchema.properties.mode.enum).toEqual(['simulator']);
		expect(marginSchema.properties.scope.enum).toEqual(['isolated']);
		expect(marginSchema.required).toEqual(expect.arrayContaining([
			'enabled', 'mode', 'supportedModes', 'noLiveFallback', 'scope',
			'status', 'state', 'flat', 'complete', 'residualDebt',
			'paused', 'blocked', 'lastErrorCategory',
		]));

		expect(contract.components.schemas.Status.description).toContain('featureFlags.binanceMarginSimulator reports ENABLE_BINANCE_MARGIN_SIMULATOR');
		expect(contract.components.schemas.Status.description).toContain('dependencies.binanceMargin reports the isolated Binance Margin simulator state');

		const statusExample = contract.components.responses.StatusResult.content['application/json'].example;
		expect(statusExample.featureFlags.binanceMarginSimulator).toBe(false);
		expect(statusExample.dependencies.binanceMargin).toMatchObject({
			enabled: false,
			mode: 'simulator',
			supportedModes: ['simulator'],
			noLiveFallback: true,
			scope: 'isolated',
			status: 'disabled',
			state: 'idle',
			flat: false,
			complete: false,
			residualDebt: '0',
		});
	});

	describe('news-monitor alert barrier fields (GH-712)', () => {
		it('types results[].alert as a structured NewsAlert schema with optional stop/target', () => {
			if (!fs.existsSync(contractPath)) return;
			const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

			const newsMonitorResponse = contract.components.schemas.NewsMonitorResponse;
			const resultItemSchema = newsMonitorResponse.properties.results.items;
			expect(resultItemSchema.$ref).toBe('#/components/schemas/NewsMonitorResult');

			const resultSchema = contract.components.schemas.NewsMonitorResult;
			expect(resultSchema.properties.alert.$ref).toBe('#/components/schemas/NewsAlert');

			const newsAlert = contract.components.schemas.NewsAlert;
			expect(newsAlert.properties.stop).toEqual(expect.objectContaining({ type: 'number' }));
			expect(newsAlert.properties.target).toEqual(expect.objectContaining({ type: 'number' }));
			expect(newsAlert.required).not.toEqual(expect.arrayContaining(['stop', 'target']));
		});

		it('includes a populated stop/target example and a no-barrier example for the news-monitor response', () => {
			if (!fs.existsSync(contractPath)) return;
			const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

			const response = contract.components.responses.NewsMonitorAnalysisResult;
			const examples = response.content['application/json'].examples;
			expect(examples.dryRun).toBeDefined();
			expect(examples.analyzedNoBarriers).toBeDefined();

			const dryRunAlert = examples.dryRun.value.results[0].alert;
			expect(typeof dryRunAlert.stop).toBe('number');
			expect(typeof dryRunAlert.target).toBe('number');
			expect(dryRunAlert.stop).toBeGreaterThan(0);
			expect(dryRunAlert.target).toBeGreaterThan(dryRunAlert.stop);

			const noBarriersAlert = examples.analyzedNoBarriers.value.results[0].alert;
			expect(noBarriersAlert.stop).toBeUndefined();
			expect(noBarriersAlert.target).toBeUndefined();
		});
	});

	describe('TestAlertRequest.text non-empty contract (GH-1157)', () => {
		// postTestAlert() forwards a caller-supplied body.text straight to
		// validateAlert(), which throws for any falsy or blank string and the handler
		// maps to 400 INVALID_REQUEST. A schema that still accepts "" lets a validator
		// or generated client build a request the endpoint always rejects.
		it('rejects an empty string on the test-alert probe text', () => {
			if (!fs.existsSync(contractPath)) return;
			const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
			const text = contract.components.schemas.TestAlertRequest.properties.text;

			expect(text.type).toBe('string');
			expect(text.minLength).toBe(1);
			expect(text.description).toContain('non-empty');
		});

		it('keeps the probe text optional so omitting it still uses the default marker', () => {
			if (!fs.existsSync(contractPath)) return;
			const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
			const schema = contract.components.schemas.TestAlertRequest;

			// The handler only substitutes its own smoke-probe marker when text is
			// absent, so requiring the field would break the documented minimal
			// `{}` request body.
			expect(schema.required).toBeUndefined();
			expect(contract.components.requestBodies.TestAlert.required).toBe(false);
			expect(contract.components.requestBodies.TestAlert.content['application/json'].examples.minimal.value)
				.toEqual({});
		});

		it('bounds every optional string field the runtime validates for emptiness', () => {
			// Generalises GH-1157: an optional string with neither `pattern` nor
			// `minLength` is unbounded below, so it accepts "" while the handler
			// rejects it. telegramChatId/whatsappChatId already carried minLength 1;
			// text did not.
			if (!fs.existsSync(contractPath)) return;
			const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
			const properties = contract.components.schemas.TestAlertRequest.properties;

			const unbounded = Object.entries(properties)
				.filter(([, schema]) => schema.type === 'string' && !schema.pattern)
				.filter(([, schema]) => schema.minLength !== 1)
				.map(([name]) => name);

			expect(unbounded).toEqual([]);
		});
	});

	describe('TestAlertResult dry-run preview contract (GH-1158)', () => {
		// The dryRun example documents the default-marker path: body {} -> the
		// handler substitutes `[TEST-ALERT] cabros-bot smoke probe <ISO timestamp>`.
		// For the telegram channel the preview is MarkdownV2Formatter#format() of that
		// text, echoed verbatim as `text` with length: preview.length, so the example
		// is pinned to the formatter instead of a hand-copied excerpt.
		it('derives the default-marker telegram preview from the formatter', () => {
			if (!fs.existsSync(contractPath)) return;
			const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
			const example = contract.components.responses.TestAlertResult
				.content['application/json'].examples.dryRun.value;
			const telegram = example.formatted.telegram;

			// The documented response carries the channel-formatted string, so the raw
			// marker is recovered by reversing MarkdownV2 escaping before it is matched
			// against the marker the handler substitutes for an empty body.
			const marker = telegram.text.replace(/\\(.)/g, '$1');
			expect(marker).toMatch(
				/^\[TEST-ALERT\] cabros-bot smoke probe \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
			);
			expect(telegram.preview).toBe(new MarkdownV2Formatter().format(marker));
			expect(telegram.text).toBe(telegram.preview);
			expect(telegram.length).toBe(telegram.preview.length);
		});

		it('keeps the dry-run side-effect-free envelope the handler returns', () => {
			if (!fs.existsSync(contractPath)) return;
			const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
			const example = contract.components.responses.TestAlertResult
				.content['application/json'].examples.dryRun.value;

			// postTestAlert() answers 200 with ok/dryRun true, persisted false and an
			// empty results array on the dry-run branch, and never writes to Firestore.
			expect(example).toEqual(expect.objectContaining({
				ok: true,
				dryRun: true,
				persisted: false,
				results: [],
			}));
			expect(Object.keys(example.formatted)).toEqual(['telegram']);
			const properties = contract.components.schemas.TestAlertResult.properties;
			expect(properties.formatted.nullable).toBe(true);
			expect(properties.formatted.description).toContain('dryRun');
		});
	});
});

const { loadPostmanCollection } = require('../../scripts/postman-collection');

describe('status dependency contract drift', () => {
	const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

	function collectRequestLeaves(node, acc = []) {
		if (Array.isArray(node)) {
			for (const child of node) collectRequestLeaves(child, acc);
		} else if (node && typeof node === 'object') {
			if (Array.isArray(node.item)) {
				collectRequestLeaves(node.item, acc);
			} else {
				acc.push(node);
			}
		}
		return acc;
	}

	function getStatusExamples() {
		const collection = loadPostmanCollection();
		return collectRequestLeaves(collection.item)
			.filter((request) => typeof request.name === 'string' && request.name.startsWith('Get Status'))
			.flatMap((request) => (request.response || [])
				.filter((response) => response.name === 'Success' || /^(200 OK|200)/.test(String(response.name)))
				.map((response) => {
					try {
						return JSON.parse(response.body);
					} catch {
						return null;
					}
				})
				.filter(Boolean));
	}

	function documentedDependencyKeys() {
		const dependencies = contract.components.schemas.Status.properties.dependencies;
		return Object.entries(dependencies.properties)
			.filter(([, schema]) => schema && schema.$ref)
			.map(([key]) => key);
	}

	it('documents multi-timeframe-only calls in confluence-family telemetry', () => {
		const enrichment = contract.components.schemas.TradingViewMcpRuntimeStatus
			.properties.enrichment;
		const confluence = enrichment.properties.confluence;

		expect(enrichment.description).toContain('multi_timeframe_analysis');
		expect(confluence.properties.enabled.description).toContain('combined_analysis');
		expect(confluence.properties.attemptedCount.description).toContain('multi_timeframe_analysis');
		expect(confluence.examples).toEqual(expect.arrayContaining([
			expect.objectContaining({
				enabled: false,
				attemptedCount: 1,
				appliedCount: 1,
				failedCount: 0,
			}),
		]));

		const collection = loadPostmanCollection();
		const item = collectRequestLeaves(collection.item)
			.find((request) => request.name === 'Get Status - confluence enrichment counters');
		const mtfOnlyExample = item.response.find((response) => /multi-timeframe-only/i.test(response.name));
		expect(mtfOnlyExample).toBeDefined();
		const body = JSON.parse(mtfOnlyExample.body);
		expect(body.featureFlags.tradingViewConfluenceEnrichment).toBe(false);
		expect(body.featureFlags.tradingViewConfluenceMultiTimeframe).toBe(true);
		expect(body.dependencies.tradingViewMcp.enrichment.confluence)
			.toMatchObject({ enabled: false, attemptedCount: 1, appliedCount: 1, failedCount: 0 });
	});

	it('documents at least one named dependency schema to guard against', () => {
		expect(documentedDependencyKeys().length).toBeGreaterThan(0);
	});

	// `requestDeadline` stamps `X-Request-Id` on every non-exempt route, so every
	// documented response should surface it. A response component that omits it
	// hides the correlation ID from generated clients precisely when an operator
	// needs it — on a provider 502. `MarketScannerBadGateway` was the one gap.
	it('declares X-Request-Id on every documented response of a request-id operation', () => {
		const spec = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const hasHeader = (node) => Boolean(node && node.headers && node.headers['X-Request-Id']);

		const missing = [];
		for (const [routePath, operations] of Object.entries(spec.paths || {})) {
			for (const [method, operation] of Object.entries(operations)) {
				if (!operation || typeof operation !== 'object' || !operation.responses) continue;
				const documentsRequestId = (operation.parameters || []).some((parameter) => {
					const ref = parameter && parameter.$ref;
					return ref === '#/components/parameters/XRequestIdHeader'
						|| (parameter && parameter.in === 'header' && parameter.name === 'x-request-id');
				});
				if (!documentsRequestId) continue;

				for (const [status, response] of Object.entries(operation.responses)) {
					const component = response.$ref
						? spec.components.responses[response.$ref.split('/').pop()]
						: response;
					if (!hasHeader(component) && !hasHeader(response)) {
						missing.push(`${method.toUpperCase()} ${routePath} ${status}`);
					}
				}
			}
		}

		expect(missing).toEqual([]);
	});

	it('documents XRequestIdHeader parameter on every non-probe API operation (issue #1272)', () => {
		const spec = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const probeRoutes = ['/healthcheck', '/ready', '/livez', '/readyz'];
		const missing = [];

		for (const [routePath, operations] of Object.entries(spec.paths || {})) {
			if (probeRoutes.includes(routePath)) continue;
			for (const [method, operation] of Object.entries(operations)) {
				if (!operation || typeof operation !== 'object' || !operation.operationId) continue;
				const hasParam = (operation.parameters || []).some(
					(p) => p && p.$ref === '#/components/parameters/XRequestIdHeader',
				);
				if (!hasParam) {
					missing.push(`${method.toUpperCase()} ${routePath}`);
				}
			}
		}

		expect(missing).toEqual([]);
	});

	it('exposes every named Status dependency in some Postman status example', () => {
		const examples = getStatusExamples();
		expect(examples.length).toBeGreaterThan(0);
		const seen = new Set();
		for (const example of examples) {
			for (const key of Object.keys(example.dependencies || {})) seen.add(key);
		}
		const missing = documentedDependencyKeys().filter((key) => !seen.has(key));
		expect(missing).toEqual([]);
	});
	// GH-637: the alert truncation fields are endpoint-specific. `DeliveryResult` is
	// shared with POST /api/alerts/{alertId}/replay, whose runtime response
	// (src/controllers/alerts/alerts.js) returns only success/alertId/replayId/results.
	// Documenting truncation there would promise replay callers fields that never appear.
	it('documents alert truncation metadata on /api/webhook/alert only', () => {
		const spec = require('../../src/openapi/openapi.json');

		const alert200 = spec.paths['/api/webhook/alert'].post.responses['200'];
		expect(alert200.$ref).toBe('#/components/responses/WebhookAlertDeliveryResult');

		const alertResponse = spec.components.responses.WebhookAlertDeliveryResult;
		expect(alertResponse.content['application/json'].schema.$ref)
			.toBe('#/components/schemas/WebhookAlertDeliveryResult');
		expect(alertResponse.content['application/json'].example.truncated).toBe(true);

		// The replay contract must stay free of the endpoint-specific fields.
		const shared = spec.components.schemas.DeliveryResult.properties;
		for (const field of ['truncated', 'originalLength', 'deliveredLength']) {
			expect(shared[field]).toBeUndefined();
		}
		expect(
			spec.paths['/api/alerts/{alertId}/replay'].post.responses['200'].$ref,
		).toBe('#/components/responses/DeliveryResult');
	});

	it('documents the structured Express fallthrough response for webhook alerts', () => {
		const spec = require('../../src/openapi/openapi.json');
		const alertResponses = spec.paths['/api/webhook/alert'].post.responses;
		const schema = spec.components.schemas.ExpressErrorEnvelope;

		expect(alertResponses['400'].$ref).toBe('#/components/responses/WebhookRequestValidationError');
		expect(alertResponses['500'].$ref).toBe('#/components/responses/ExpressFallthroughError');
		expect(schema.required).toEqual(expect.arrayContaining([
			'success',
			'error',
			'code',
			'requestId',
			'retryable',
		]));
		expect(schema.properties.sentryEventId.type).toBe('string');
		expect(spec.components.responses.ExpressFallthroughError.content['application/json'].examples)
			.toHaveProperty('sentryUnavailable');
	});

	it('documents global Express 500 responses and body-parser 400/413/415 responses', () => {
		const spec = require('../../src/openapi/openapi.json');
		const operations = Object.entries(spec.paths).flatMap(([path, pathItem]) => Object.entries(pathItem)
			.filter(([method]) => ['get', 'post', 'put', 'patch', 'delete', 'options', 'head'].includes(method))
			.map(([method, operation]) => ({ path, method, operation })));
		const missingFallthrough500 = operations
			.filter(({ operation }) => !operation.responses?.['500'])
			.map(({ method, path }) => `${method.toUpperCase()} ${path}`);
		const missingBodyParserErrors = operations
			.filter(({ operation }) => operation.requestBody && (
				!operation.responses?.['400'] || !operation.responses?.['413'] || !operation.responses?.['415']
			))
			.map(({ method, path }) => `${method.toUpperCase()} ${path}`);
		const incorrectlyDocumented413 = operations
			.filter(({ operation }) => operation.responses?.['413']
				&& operation.responses['413'].$ref !== '#/components/responses/PayloadTooLarge')
			.map(({ method, path }) => `${method.toUpperCase()} ${path}`);
		const incorrectlyDocumented415 = operations
			.filter(({ operation }) => operation.requestBody
				&& operation.responses?.['415']?.$ref !== '#/components/responses/ExpressParserError')
			.map(({ method, path }) => `${method.toUpperCase()} ${path}`);

		expect(missingFallthrough500).toEqual([]);
		expect(missingBodyParserErrors).toEqual([]);
		expect(incorrectlyDocumented413).toEqual([]);
		expect(incorrectlyDocumented415).toEqual([]);
		expect(spec.components.schemas.Error.properties.sentryEventId.type).toBe('string');
		expect(spec.components.schemas.ExpressErrorEnvelope.properties.sentryEventId.type).toBe('string');
		expect(spec.components.responses.PayloadTooLarge.content['application/json'].schema.oneOf).toEqual([
			{ $ref: '#/components/schemas/PayloadTooLarge' },
			{ $ref: '#/components/schemas/ExpressErrorEnvelope' },
		]);
		expect(spec.components.responses.PayloadTooLarge.content['application/json'].examples)
			.toHaveProperty('urlEncodedParameterLimit');
		const payloadTooLargeSchema = spec.components.schemas.PayloadTooLarge;
		expect(payloadTooLargeSchema.required).toEqual(expect.arrayContaining([
			'code',
			'requestId',
			'retryable',
		]));
		expect(spec.components.responses.PayloadTooLarge.content['application/json'].examples.bodySize.value)
			.toEqual(expect.objectContaining({
				code: 'PAYLOAD_TOO_LARGE',
				requestId: expect.any(String),
				retryable: false,
			}));
		expect(spec.components.responses.ExpressParserError.content['application/json'].schema.$ref)
			.toBe('#/components/schemas/ExpressErrorEnvelope');
		expect(spec.components.responses.ExpressParserError.headers['X-Request-Id'].$ref)
			.toBe('#/components/headers/XRequestIdResponseHeader');
		expect(spec.components.responses.ExpressParserError.content['application/json'].examples.unsupportedCharset.value)
			.toEqual({
				success: false,
				error: 'Request could not be processed',
				code: 'INVALID_REQUEST',
				requestId: 'req-unsupported-charset-001',
				retryable: false,
			});
		expect(spec.paths['/api/webhook/message'].post.responses['500'].$ref)
			.toBe('#/components/responses/Error');
	});

	it('documents every lastErrorCategory the remote-config service can emit', () => {
		// The service emits `invalid_value` on a SUCCESSFUL load whose values failed
		// schema validation. A client validating responses against the published spec
		// must not reject that value, so the enum has to list it.
		const spec = require('../../src/openapi/openapi.json');
		const enumValues = spec.components.schemas.FirebaseRemoteConfigDependency
			.properties.lastErrorCategory.enum;

		for (const category of ['load_failed', 'template_not_published', 'invalid_value', 'stale', 'timeout']) {
			expect(enumValues).toContain(category);
		}
	});

	it('models persistent write health nulls with OpenAPI 3.1 JSON Schema types', () => {
		const spec = require('../../src/openapi/openapi.json');
		const properties = spec.components.schemas.PersistentWriteDomainHealth.properties;

		for (const field of ['lastSuccessAt', 'lastFailureAt', 'lastFailureCategory']) {
			expect(properties[field].type).toEqual(['string', 'null']);
		}
		expect(properties.lastFailureCategory.enum).toContain(null);
	});

	it('requires persistent write health in the status schema and includes it in the example', () => {
		const spec = require('../../src/openapi/openapi.json');
		const dependencies = spec.components.schemas.Status.properties.dependencies;
		const statusExample = spec.components.responses.StatusResult.content['application/json'].example;

		expect(spec.components.schemas.Status.required).toContain('dependencies');
		expect(dependencies.required).toContain('persistentWriteHealth');
		expect(statusExample.dependencies).toHaveProperty('persistentWriteHealth');
	});

	it('documents bounded startup jitter on the status and capabilities contract', () => {
		const spec = require('../../src/openapi/openapi.json');
		const startupJitterRef = spec.components.schemas.Status.properties.dependencies.properties.startupJitter;
		const startupJitter = spec.components.schemas.StartupJitter;
		const statusExample = spec.components.responses.StatusResult.content['application/json'].example;

		expect(startupJitterRef).toEqual({ $ref: '#/components/schemas/StartupJitter' });
		expect(startupJitter.required).toEqual(['global', 'signalOutcome', 'redrive', 'scannerPreset', 'remoteConfig']);
		for (const field of startupJitter.required) {
			expect(startupJitter.properties[field]).toEqual(expect.objectContaining({
				type: 'integer',
				minimum: 0,
				maximum: 30000,
			}));
		}
		expect(statusExample.dependencies.startupJitter).toEqual({
			global: 5000,
			signalOutcome: 5000,
			redrive: 5000,
			scannerPreset: 5000,
			remoteConfig: 5000,
		});
	});

	it('documents telegramCommandRateLimiting on the status schema and StatusResult example (issue #1183)', () => {
		const spec = require('../../src/openapi/openapi.json');
		const statusDescription = spec.components.schemas.Status.description;
		const statusExample = spec.components.responses.StatusResult.content['application/json'].example;

		expect(statusDescription).toContain('featureFlags.telegramCommandRateLimiting reports ENABLE_TELEGRAM_COMMAND_RATE_LIMITING');
		expect(statusExample.featureFlags.telegramCommandRateLimiting).toBe(true);
	});

	it('documents deployment provenance identity on stored alerts and rollup on alert summary (issue #1169)', () => {
		const spec = require('../../src/openapi/openapi.json');
		const storedAlert = spec.components.schemas.StoredAlert;
		const alertSummary = spec.components.schemas.AlertSummary;
		const deploymentIdentity = spec.components.schemas.DeploymentIdentity;
		const deploymentSummaryItem = spec.components.schemas.DeploymentSummaryItem;

		expect(storedAlert.properties.deployment).toEqual({ $ref: '#/components/schemas/DeploymentIdentity' });
		expect(alertSummary.properties.deployments).toEqual({
			type: 'array',
			description: expect.any(String),
			items: { $ref: '#/components/schemas/DeploymentSummaryItem' },
		});
		expect(deploymentIdentity.properties).toHaveProperty('platform');
		expect(deploymentIdentity.properties).toHaveProperty('gitSha');
		expect(deploymentIdentity.properties).toHaveProperty('service');
		expect(deploymentIdentity.properties).toHaveProperty('runtimeVersion');
		expect(deploymentSummaryItem.required).toEqual(expect.arrayContaining(['count', 'lastSeen']));
	});

	it('documents tiered rate-limit responses and their positive retry delay', () => {
		const spec = require('../../src/openapi/openapi.json');
		const response = spec.components.responses.RateLimitExceeded;
		const schema = spec.components.schemas.RateLimitError;

		expect(spec.info.description).toContain('All webhook/news ingest paths share an aggregate 1,000-request bucket');
		expect(response.description).toContain('Tiered webhook/news ingest requests also enforce the shared aggregate limit');
		expect(response.content['application/json'].schema).toEqual({
			$ref: '#/components/schemas/RateLimitError',
		});
		expect(Object.keys(response.headers)).toEqual(expect.arrayContaining([
			'X-RateLimit-Limit',
			'X-RateLimit-Remaining',
			'X-RateLimit-Reset',
			'Retry-After',
			'X-Request-Id',
		]));
		expect(schema.required).toEqual(expect.arrayContaining([
			'success',
			'error',
			'code',
			'retryable',
			'retryAfterSeconds',
		]));
		expect(schema.properties.retryAfterSeconds).toEqual(expect.objectContaining({
			type: 'integer',
			minimum: 1,
		}));

		const tieredOperations = [
			['/api/webhook/alert', 'post'],
			['/api/webhook/message', 'post'],
			['/api/webhook/expanded-analysis-alert', 'post'],
			['/api/webhook/market-scanner-alert', 'post'],
			['/api/webhook/symbol-analysis', 'post'],
			['/api/webhook/volume-confirmation', 'post'],
			['/api/news-monitor', 'get'],
			['/api/news-monitor', 'post'],
			['/api/trading/binance/orders', 'get'],
			['/api/trading/binance/orders', 'post'],
			['/api/trading/binance/orders', 'delete'],
			['/api/trading/binance/orders/preview', 'post'],
			['/api/status', 'get'],
			['/api/capabilities', 'get'],
			['/api/watchlist/decisions', 'post'],
		];

		for (const [routePath, method] of tieredOperations) {
			expect(spec.paths[routePath][method].responses['429']).toEqual({
				$ref: '#/components/responses/RateLimitExceeded',
			});
		}
	});

	describe('Batch alert IDs nonblank contract (GH-1174)', () => {
		const requestBodies = ['BatchDeleteAlerts', 'BatchExportAlerts', 'BatchReplayAlerts'];
		const spec = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

		it.each(requestBodies)('declares minLength: 1 and pattern: "\\S" on alertIds items in %s', (bodyName) => {
			const schema = spec.components.requestBodies[bodyName].content['application/json'].schema;
			const alertIdsProp = schema.properties.alertIds;

			expect(alertIdsProp.type).toBe('array');
			expect(alertIdsProp.items).toEqual(expect.objectContaining({
				type: 'string',
				minLength: 1,
				pattern: '\\S',
			}));
		});

		it('matches non-empty string and rejects empty/whitespace-only with regex pattern "\\S"', () => {
			const regex = new RegExp('\\S');

			expect(regex.test('')).toBe(false);
			expect(regex.test(' ')).toBe(false);
			expect(regex.test('   ')).toBe(false);
			expect(regex.test('\t')).toBe(false);
			expect(regex.test('\n')).toBe(false);
			expect(regex.test('alert-1')).toBe(true);
			expect(regex.test('doc_123456')).toBe(true);
			expect(regex.test('a')).toBe(true);
		});
	});

	it('documents IfNoneMatch and 304 NotModified for every conditionalGet-wrapped GET route (#862)', () => {
		if (!fs.existsSync(contractPath)) return;
		const spec = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
		const routesSource = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'routes', 'index.js'), 'utf8');
		const appSource = fs.readFileSync(path.join(__dirname, '..', '..', 'app.js'), 'utf8');

		const wrappedPaths = [];
		for (const match of routesSource.matchAll(/router\.get\(['"]([^'"]+)['"][^;]*conditionalGet\(/g)) {
			wrappedPaths.push(`/api${match[1]}`);
		}
		for (const match of appSource.matchAll(/app\.get\(['"]([^'"]+)['"][^;]*withConditionalGet\(/g)) {
			wrappedPaths.push(match[1]);
		}

		expect(wrappedPaths.length).toBeGreaterThan(0);
		expect(spec.components.parameters.IfNoneMatch).toBeDefined();
		expect(spec.components.responses.NotModified).toBeDefined();

		for (const rawPath of wrappedPaths) {
			const openapiPath = rawPath.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
			const op = spec.paths[openapiPath]?.get;
			expect(op).toBeDefined();
			expect(op.parameters).toEqual(expect.arrayContaining([
				{ $ref: '#/components/parameters/IfNoneMatch' },
			]));
			expect(op.responses['304']).toEqual({
				$ref: '#/components/responses/NotModified',
			});
		}
	});
});
