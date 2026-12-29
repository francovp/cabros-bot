/**
 * Unit tests for SentryService
 * Feature: 005-sentry-runtime-errors
 *
 * Tests cover:
 * - T010: ErrorEvent building with correct channel, type, environment, and contexts
 * - T018: captureEvent never throws (returns captured=false with skippedReason)
 * - T023: MonitoringConfiguration resolution for various env combinations
 */

const Sentry = require('@sentry/node');
const { SentryService, FEATURE_NAMES, shouldSendAlertContent } = require('../../src/services/monitoring/SentryService');
const { getDeploymentIdentity } = require('../../src/lib/deploymentEnvironment');

describe('SentryService', () => {
	let service;
	const originalEnv = process.env;

	beforeEach(() => {
		// Create fresh instance for each test
		service = new SentryService();
		// Reset env vars
		process.env = { ...originalEnv };
		delete process.env.VERCEL_ENV;
		delete process.env.VERCEL_GIT_COMMIT_SHA;
		delete process.env.VERCEL_GIT_REPO_OWNER;
		delete process.env.VERCEL_GIT_REPO_OWNER_NAME;
		delete process.env.VERCEL_GIT_REPO_SLUG;
		delete process.env.RAILWAY_ENVIRONMENT_NAME;
		delete process.env.RAILWAY_GIT_COMMIT_SHA;
		delete process.env.RAILWAY_GIT_PULL_REQUEST_NUMBER;
		delete process.env.RAILWAY_GIT_REPO_OWNER;
		delete process.env.RAILWAY_GIT_REPO_NAME;
		delete process.env.RENDER_GIT_COMMIT;
		delete process.env.GIT_COMMIT;
		delete process.env.COMMIT_SHA;
		delete process.env.GITHUB_SHA;
		delete process.env.SOURCE_VERSION;
		// Clear all mocks
		jest.clearAllMocks();
	});

	afterEach(() => {
		process.env = originalEnv;
		service._reset();
	});

	describe('Configuration Resolution (T023)', () => {
		describe('environment derivation', () => {
			it('should use SENTRY_ENVIRONMENT when set', () => {
				process.env.SENTRY_ENVIRONMENT = 'custom-env';
				process.env.NODE_ENV = 'production';
				process.env.RENDER = 'true';

				const env = service._deriveEnvironment();
				expect(env).toBe('custom-env');
			});

			it('should return preview when RENDER=true and IS_PULL_REQUEST=true', () => {
				process.env.RENDER = 'true';
				process.env.IS_PULL_REQUEST = 'true';
				delete process.env.SENTRY_ENVIRONMENT;

				const env = service._deriveEnvironment();
				expect(env).toBe('preview');
			});

			it('should return preview when VERCEL_ENV=preview', () => {
				process.env.VERCEL_ENV = 'preview';
				delete process.env.SENTRY_ENVIRONMENT;

				const env = service._deriveEnvironment();
				expect(env).toBe('preview');
			});

			it('should return production when NODE_ENV=production', () => {
				process.env.NODE_ENV = 'production';
				delete process.env.SENTRY_ENVIRONMENT;
				delete process.env.RENDER;

				const env = service._deriveEnvironment();
				expect(env).toBe('production');
			});

			it('should return production when RENDER=true (without PR)', () => {
				process.env.RENDER = 'true';
				process.env.IS_PULL_REQUEST = 'false';
				delete process.env.SENTRY_ENVIRONMENT;
				process.env.NODE_ENV = 'development';

				const env = service._deriveEnvironment();
				expect(env).toBe('production');
			});

			it('should return development when no production indicators', () => {
				delete process.env.SENTRY_ENVIRONMENT;
				delete process.env.RENDER;
				process.env.NODE_ENV = 'development';

				const env = service._deriveEnvironment();
				expect(env).toBe('development');
			});
		});

		describe('release derivation', () => {
			it('should use SENTRY_RELEASE when set', () => {
				process.env.SENTRY_RELEASE = 'v1.2.3';
				process.env.RENDER_GIT_COMMIT = 'abc123def';

				const release = service._deriveRelease();
				expect(release).toBe('v1.2.3');
			});

			it('should derive from RENDER_GIT_COMMIT when available', () => {
				delete process.env.SENTRY_RELEASE;
				process.env.RENDER_GIT_COMMIT = 'abc123defghijk';
				process.env.RENDER_GIT_REPO_SLUG = 'myorg/myrepo';

				const release = service._deriveRelease();
				expect(release).toBe('myorg/myrepo@abc123d');
			});

			it('should use default repo slug when RENDER_GIT_REPO_SLUG not set', () => {
				delete process.env.SENTRY_RELEASE;
				process.env.RENDER_GIT_COMMIT = 'abc123defghijk';
				delete process.env.RENDER_GIT_REPO_SLUG;

				const release = service._deriveRelease();
				expect(release).toBe('cabros-bot@abc123d');
			});

			it('should derive a release from the local git identity when deployment metadata is absent', () => {
				delete process.env.SENTRY_RELEASE;
				delete process.env.RENDER_GIT_COMMIT;
				delete process.env.RENDER_GIT_REPO_SLUG;

				const localGitSha = getDeploymentIdentity().gitSha;
				expect(localGitSha).toMatch(/^[0-9a-f]{7,40}$/i);

				const release = service._deriveRelease();
				expect(release).toBe(`cabros-bot@${localGitSha.substring(0, 7)}`);
			});
		});

		describe('enabled flag', () => {
			it('should be enabled when ENABLE_SENTRY=true and DSN set', () => {
				process.env.ENABLE_SENTRY = 'true';
				process.env.SENTRY_DSN = 'https://key@sentry.io/123';

				const config = service._buildConfiguration();
				expect(config.enabled).toBe(true);
			});

			it('should be disabled when ENABLE_SENTRY is not true', () => {
				process.env.ENABLE_SENTRY = 'false';
				process.env.SENTRY_DSN = 'https://key@sentry.io/123';

				const config = service._buildConfiguration();
				expect(config.enabled).toBe(false);
			});

			it('should be disabled when SENTRY_DSN is missing', () => {
				process.env.ENABLE_SENTRY = 'true';
				delete process.env.SENTRY_DSN;

				const config = service._buildConfiguration();
				expect(config.enabled).toBe(false);
			});

			it('should be disabled when SENTRY_DSN is empty', () => {
				process.env.ENABLE_SENTRY = 'true';
				process.env.SENTRY_DSN = '';

				const config = service._buildConfiguration();
				expect(config.enabled).toBe(false);
			});
		});

		describe('sendAlertContent', () => {
			it('should default to true', () => {
				delete process.env.SENTRY_SEND_ALERT_CONTENT;

				const config = service._buildConfiguration();
				expect(config.sendAlertContent).toBe(true);
			});

			it('should be false when SENTRY_SEND_ALERT_CONTENT=false', () => {
				process.env.SENTRY_SEND_ALERT_CONTENT = 'false';

				const config = service._buildConfiguration();
				expect(config.sendAlertContent).toBe(false);
			});

			it('should be true for any value other than false', () => {
				process.env.SENTRY_SEND_ALERT_CONTENT = 'true';

				const config = service._buildConfiguration();
				expect(config.sendAlertContent).toBe(true);
			});
		});

		describe('shouldSendAlertContent (module export)', () => {
			it('returns true when SENTRY_SEND_ALERT_CONTENT is unset (matches docs default true)', () => {
				delete process.env.SENTRY_SEND_ALERT_CONTENT;
				expect(shouldSendAlertContent()).toBe(true);
			});

			it('returns false when SENTRY_SEND_ALERT_CONTENT=false', () => {
				process.env.SENTRY_SEND_ALERT_CONTENT = 'false';
				expect(shouldSendAlertContent()).toBe(false);
			});

			it('returns true when SENTRY_SEND_ALERT_CONTENT=true', () => {
				process.env.SENTRY_SEND_ALERT_CONTENT = 'true';
				expect(shouldSendAlertContent()).toBe(true);
			});

			it('returns true when SENTRY_SEND_ALERT_CONTENT is an arbitrary non-false value', () => {
				process.env.SENTRY_SEND_ALERT_CONTENT = 'YES';
				expect(shouldSendAlertContent()).toBe(true);
			});

			it('returns true when SENTRY_SEND_ALERT_CONTENT is the empty string', () => {
				process.env.SENTRY_SEND_ALERT_CONTENT = '';
				expect(shouldSendAlertContent()).toBe(true);
			});
		});

		describe('sampleRateErrors', () => {
			it('should default to 1.0', () => {
				delete process.env.SENTRY_SAMPLE_RATE_ERRORS;

				const config = service._buildConfiguration();
				expect(config.sampleRateErrors).toBe(1.0);
			});

			it('should parse float from env', () => {
				process.env.SENTRY_SAMPLE_RATE_ERRORS = '0.5';

				const config = service._buildConfiguration();
				expect(config.sampleRateErrors).toBe(0.5);
			});

			it('should allow zero value from env', () => {
				process.env.SENTRY_SAMPLE_RATE_ERRORS = '0';

				const config = service._buildConfiguration();
				expect(config.sampleRateErrors).toBe(0);
			});
		});

		describe('tracesSampleRate', () => {
			it('should be undefined when not configured', () => {
				delete process.env.SENTRY_TRACES_SAMPLE_RATE;

				const config = service._buildConfiguration();
				expect(config.tracesSampleRate).toBeUndefined();
			});

			it('should parse traces sample rate from env', () => {
				process.env.SENTRY_TRACES_SAMPLE_RATE = '0.25';

				const config = service._buildConfiguration();
				expect(config.tracesSampleRate).toBe(0.25);
			});

			it('should clamp traces sample rate above 1.0', () => {
				process.env.SENTRY_TRACES_SAMPLE_RATE = '5';

				const config = service._buildConfiguration();
				expect(config.tracesSampleRate).toBe(1);
			});
		});

		describe('runtime diagnostics', () => {
			it('should expose effective routing and sampling without exposing DSN credentials', () => {
				process.env.ENABLE_SENTRY = 'true';
				process.env.SENTRY_DSN = 'https://public-key:private-secret@sentry.example:9000/prefix/4510434640330752?token=query-secret';
				process.env.SENTRY_ENVIRONMENT = 'production';
				process.env.SENTRY_RELEASE = 'cabros-bot@abc1234';
				process.env.SENTRY_TRACES_SAMPLE_RATE = '0.25';

				service.init();

				const diagnostics = service.getRuntimeDiagnostics();
				expect(diagnostics).toEqual({
					initialized: true,
					environment: 'production',
					release: 'cabros-bot@abc1234',
					tracesSampleRate: 0.25,
					tracingEnabled: true,
					dsnRouting: {
						configured: true,
						host: 'sentry.example:9000',
						projectId: '4510434640330752',
					},
				});
				expect(JSON.stringify(diagnostics)).not.toContain('public-key');
				expect(JSON.stringify(diagnostics)).not.toContain('private-secret');
				expect(JSON.stringify(diagnostics)).not.toContain('query-secret');
			});

			it('should report tracing disabled when the sample rate is missing or zero', () => {
				process.env.ENABLE_SENTRY = 'true';
				process.env.SENTRY_DSN = 'https://key@sentry.example/123';
				delete process.env.SENTRY_TRACES_SAMPLE_RATE;
				service.init();

				expect(service.getRuntimeDiagnostics()).toMatchObject({
					tracesSampleRate: null,
					tracingEnabled: false,
				});

				process.env.SENTRY_TRACES_SAMPLE_RATE = '0';
				service.init();
				expect(service.getRuntimeDiagnostics()).toMatchObject({
					tracesSampleRate: 0,
					tracingEnabled: false,
				});
			});
		});

		describe('console log levels', () => {
			it('should default to warn and error', () => {
				delete process.env.SENTRY_CONSOLE_LOG_LEVELS;

				const config = service._buildConfiguration();
				expect(config.consoleLogLevels).toEqual(['warn', 'error']);
			});

			it('should parse comma-separated console log levels from env', () => {
				process.env.SENTRY_CONSOLE_LOG_LEVELS = 'log, warn, error';

				const config = service._buildConfiguration();
				expect(config.consoleLogLevels).toEqual(['log', 'warn', 'error']);
			});

			it('should ignore invalid and duplicate console log levels', () => {
				process.env.SENTRY_CONSOLE_LOG_LEVELS = 'warn, nope, error, warn, trace';

				const config = service._buildConfiguration();
				expect(config.consoleLogLevels).toEqual(['warn', 'error', 'trace']);
			});

			it('should fall back to default levels when env has no valid levels', () => {
				process.env.SENTRY_CONSOLE_LOG_LEVELS = 'verbose,notice';

				const config = service._buildConfiguration();
				expect(config.consoleLogLevels).toEqual(['warn', 'error']);
			});
		});
	});

	describe('init()', () => {
		it('should initialize Sentry when enabled', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';

			service.init();

			expect(Sentry.init).toHaveBeenCalledTimes(1);
			expect(Sentry.init).toHaveBeenCalledWith(expect.objectContaining({
				dsn: 'https://key@sentry.io/123',
			}));
			const initOptions = Sentry.init.mock.calls[0][0];
			expect(initOptions.tracesSampleRate).toBeUndefined();
			expect(service.isEnabled()).toBe(true);
			expect(service.getState().configured).toBe(true);
		});

		it('should initialize tracing when traces sample rate is configured', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			process.env.SENTRY_TRACES_SAMPLE_RATE = '0.2';

			service.init();

			const initOptions = Sentry.init.mock.calls[0][0];
			expect(initOptions.tracesSampleRate).toBe(0.2);
			expect(service.isTracingEnabled()).toBe(true);
		});

		it('should log profiling as disabled when its sample rate is zero', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			process.env.SENTRY_TRACES_SAMPLE_RATE = '0.2';
			process.env.SENTRY_PROFILE_SESSION_SAMPLE_RATE = '0';

			const consoleInfo = jest.spyOn(console, 'info').mockImplementation(() => {});
			try {
				service.init();
				expect(consoleInfo).toHaveBeenCalledWith(expect.stringContaining('profiling=disabled'));
				expect(Sentry.init.mock.calls[0][0].profileSessionSampleRate).toBeUndefined();
			} finally {
				consoleInfo.mockRestore();
			}
		});

		it('should enable Sentry logs for console warn and error', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';

			service.init();

			const initOptions = Sentry.init.mock.calls[0][0];
			expect(initOptions.enableLogs).toBe(true);

			const defaultIntegrations = ['default-integration'];
			const integrations = initOptions.integrations(defaultIntegrations);

			expect(Sentry.consoleLoggingIntegration).toHaveBeenCalledWith({ levels: ['warn', 'error'] });
			expect(Sentry.consoleIntegration).not.toHaveBeenCalled();
			expect(integrations).toEqual(['default-integration', 'console-logging-integration']);
		});

		it('should initialize Sentry logs with configured console levels', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			process.env.SENTRY_CONSOLE_LOG_LEVELS = 'log,error';

			service.init();

			const initOptions = Sentry.init.mock.calls[0][0];
			initOptions.integrations([]);

			expect(Sentry.consoleLoggingIntegration).toHaveBeenCalledWith({ levels: ['log', 'error'] });
		});

		it('should not initialize Sentry when disabled', () => {
			process.env.ENABLE_SENTRY = 'false';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';

			service.init();

			expect(Sentry.init).not.toHaveBeenCalled();
			expect(service.isEnabled()).toBe(false);
			expect(service.getState().lastInitError).toBe('ENABLE_SENTRY is not true');
		});

		it('should not initialize Sentry when DSN missing', () => {
			process.env.ENABLE_SENTRY = 'true';
			delete process.env.SENTRY_DSN;

			service.init();

			expect(Sentry.init).not.toHaveBeenCalled();
			expect(service.isEnabled()).toBe(false);
			expect(service.getState().lastInitError).toBe('SENTRY_DSN not configured');
		});
	});

	describe('captureEvent() (T018)', () => {
		it('should return captured=false when monitoring disabled', () => {
			process.env.ENABLE_SENTRY = 'false';
			service.init();

			const result = service.captureEvent({
				event: {
					type: 'runtime_error',
					channel: 'http-alert',
					message: 'Test error',
					environment: 'development',
					isProcessLevel: false,
					timestamp: Date.now(),
				},
			});

			expect(result.captured).toBe(false);
			expect(result.skippedReason).toBeDefined();
			expect(Sentry.captureException).not.toHaveBeenCalled();
		});

		it('should capture event when enabled', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			service.init();

			const result = service.captureEvent({
				event: {
					type: 'runtime_error',
					channel: 'http-alert',
					message: 'Test error',
					environment: 'development',
					isProcessLevel: false,
					timestamp: Date.now(),
				},
			});

			expect(result.captured).toBe(true);
			expect(result.eventId).toBe('mock-event-id');
			expect(Sentry.captureException).toHaveBeenCalledTimes(1);
		});

		it('should never throw even if Sentry fails', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			service.init();

			// Make Sentry.captureException throw
			Sentry.captureException.mockImplementationOnce(() => {
				throw new Error('Sentry SDK error');
			});

			// Should not throw
			const result = service.captureEvent({
				event: {
					type: 'runtime_error',
					channel: 'http-alert',
					message: 'Test error',
					environment: 'development',
					isProcessLevel: false,
					timestamp: Date.now(),
				},
			});

			expect(result.captured).toBe(false);
			expect(result.skippedReason).toContain('Capture error');
		});
	});

	describe('captureInfo()', () => {
		it('captures a sanitized info message with structured timer drain metrics', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			service.init();
			expect(typeof service.captureInfo).toBe('function');

			const result = service.captureInfo({
				message: 'shutdown.timer_drain',
				feature: 'shutdown.timer_drain',
				extra: { registered: 2, drained: 1, failed: 1 },
			});

			expect(result).toMatchObject({ captured: true, eventId: 'mock-event-id' });
			expect(Sentry.captureMessage).toHaveBeenCalledWith('shutdown.timer_drain', expect.objectContaining({
				level: 'info',
				tags: expect.objectContaining({ feature: 'shutdown.timer_drain', channel: 'process' }),
				extra: { registered: 2, drained: 1, failed: 1 },
			}));
		});
	});

	describe('ErrorEvent Building (T010)', () => {
		beforeEach(() => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			service.init();
		});

		describe('captureRuntimeError', () => {
			it('should build correct event for http-alert channel', () => {
				const httpContext = {
					endpoint: '/api/webhook/alert',
					method: 'POST',
					statusCode: 500,
					requestId: 'req-123',
				};

				service.captureRuntimeError({
					channel: 'http-alert',
					error: new Error('Test HTTP error'),
					http: httpContext,
				});

				expect(Sentry.captureException).toHaveBeenCalledWith(
					expect.any(Error),
					expect.objectContaining({
						tags: expect.objectContaining({
							channel: 'http-alert',
							feature: 'alerts',
							error_type: 'runtime_error',
							is_process_level: 'false',
						}),
						contexts: expect.objectContaining({
							http: httpContext,
						}),
					}),
				);
			});

			// Issue #1285 relies on this: `captureRuntimeError` reads a fixed
			// allow-list and silently drops an unsupported `tags` field, so a
			// category passed any other way never reaches Sentry.
			it('maps extra.category onto a Sentry category tag', () => {
				service.captureRuntimeError({
					channel: 'alerts-controller',
					error: new Error('Alert storage is enabled but Firestore is unavailable.'),
					extra: { category: 'failed_precondition', missingIndex: true },
				});

				expect(Sentry.captureException).toHaveBeenCalledWith(
					expect.any(Error),
					expect.objectContaining({
						tags: expect.objectContaining({ category: 'failed_precondition' }),
						extra: expect.objectContaining({ category: 'failed_precondition', missingIndex: true }),
					}),
				);
			});

			it('should build correct event for news-monitor channel', () => {
				const newsContext = {
					symbolCount: 5,
					alertsSent: 2,
					summaryStatus: { analyzed: 3, cached: 1, timeout: 1, error: 0 },
				};

				service.captureRuntimeError({
					channel: 'news-monitor',
					error: new Error('Test news error'),
					news: newsContext,
				});

				expect(Sentry.captureException).toHaveBeenCalledWith(
					expect.any(Error),
					expect.objectContaining({
						tags: expect.objectContaining({
							channel: 'news-monitor',
							feature: 'news-monitor',
						}),
					}),
				);
			});

			it('should build correct event for telegram channel', () => {
				service.captureRuntimeError({
					channel: 'telegram',
					error: new Error('Telegram error'),
				});

				expect(Sentry.captureException).toHaveBeenCalledWith(
					expect.any(Error),
					expect.objectContaining({
						tags: expect.objectContaining({
							channel: 'telegram',
							feature: 'telegram-alerts',
						}),
					}),
				);
			});

			it('should build correct event for whatsapp channel', () => {
				service.captureRuntimeError({
					channel: 'whatsapp',
					error: new Error('WhatsApp error'),
				});

				expect(Sentry.captureException).toHaveBeenCalledWith(
					expect.any(Error),
					expect.objectContaining({
						tags: expect.objectContaining({
							channel: 'whatsapp',
							feature: 'whatsapp-alerts',
						}),
					}),
				);
			});

			it('should include alert context when provided', () => {
				const alertContext = {
					textLength: 150,
					hasEnrichment: true,
					enrichedSource: 'gemini-grounding',
					truncated: false,
				};

				service.captureRuntimeError({
					channel: 'http-alert',
					error: new Error('Alert error'),
					alert: alertContext,
				});

				expect(Sentry.captureException).toHaveBeenCalledWith(
					expect.any(Error),
					expect.objectContaining({
						contexts: expect.objectContaining({
							alert: {
								textLength: 150,
								hasEnrichment: true,
								enrichedSource: 'gemini-grounding',
								truncated: false,
							},
						}),
					}),
				);
			});
		});

		describe('captureExternalFailure', () => {
			it('should build correct event for external provider failure', () => {
				const externalContext = {
					provider: 'whatsapp-greenapi',
					attemptCount: 3,
					durationMs: 5000,
					lastErrorMessage: 'Connection timeout',
					lastErrorCode: 'ETIMEDOUT',
				};

				service.captureExternalFailure({
					channel: 'whatsapp',
					external: externalContext,
				});

				expect(Sentry.captureException).toHaveBeenCalledWith(
					expect.any(Error),
					expect.objectContaining({
						tags: expect.objectContaining({
							channel: 'whatsapp',
							error_type: 'external_failure',
						}),
						contexts: expect.objectContaining({
							external: externalContext,
						}),
					}),
				);
			});

			it('should group external failures with a deterministic fingerprint', () => {
				service.captureExternalFailure({
					channel: 'telegram',
					external: {
						provider: 'telegram-api',
						attemptCount: 2,
						durationMs: 3000,
						lastErrorCode: 429,
					},
				});

				const [, scope] = Sentry.captureException.mock.calls[0];
				expect(scope.fingerprint).toEqual(['external_failure', 'telegram', 'telegram-api', '429']);
			});

			it('should set correct message format for external failure', () => {
				service.captureExternalFailure({
					channel: 'telegram',
					external: {
						provider: 'telegram-api',
						attemptCount: 2,
						durationMs: 3000,
					},
				});

				const capturedError = Sentry.captureException.mock.calls[0][0];
				expect(capturedError.message).toBe('External failure: telegram-api after 2 attempt(s)');
			});
		});

		describe('captureProcessError', () => {
			it('should build correct event for uncaughtException', () => {
				service.captureProcessError({
					error: new Error('Uncaught test error'),
					source: 'uncaughtException',
				});

				expect(Sentry.captureException).toHaveBeenCalledWith(
					expect.any(Error),
					expect.objectContaining({
						tags: expect.objectContaining({
							channel: 'process',
							feature: 'process',
							error_type: 'process_error',
							is_process_level: 'true',
						}),
						extra: expect.objectContaining({
							processErrorSource: 'uncaughtException',
						}),
					}),
				);
			});

			it('should build correct event for unhandledRejection', () => {
				service.captureProcessError({
					error: new Error('Unhandled rejection'),
					source: 'unhandledRejection',
				});

				expect(Sentry.captureException).toHaveBeenCalledWith(
					expect.any(Error),
					expect.objectContaining({
						extra: expect.objectContaining({
							processErrorSource: 'unhandledRejection',
						}),
					}),
				);
			});
		});
	});

	describe('FEATURE_NAMES mapping', () => {
		it('should have correct feature names for all channels', () => {
			expect(FEATURE_NAMES['http-alert']).toBe('alerts');
			expect(FEATURE_NAMES['news-monitor']).toBe('news-monitor');
			expect(FEATURE_NAMES['telegram']).toBe('telegram-alerts');
			expect(FEATURE_NAMES['whatsapp']).toBe('whatsapp-alerts');
			expect(FEATURE_NAMES['discord']).toBe('discord-alerts');
			expect(FEATURE_NAMES['grounding']).toBe('gemini-grounding');
			expect(FEATURE_NAMES['news-enrichment']).toBe('news-enrichment');
			expect(FEATURE_NAMES['process']).toBe('process');
		});
	});

	describe('flush()', () => {
		it('should return true when monitoring is disabled', async () => {
			process.env.ENABLE_SENTRY = 'false';
			service.init();

			const result = await service.flush();
			expect(result).toBe(true);
			expect(Sentry.flush).not.toHaveBeenCalled();
		});

		it('should call Sentry.flush when enabled', async () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			service.init();

			await service.flush(3000);
			expect(Sentry.flush).toHaveBeenCalledWith(3000);
		});
	});

	describe('span helpers', () => {
		it('should return null from startInactiveSpan when tracing is disabled', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			delete process.env.SENTRY_TRACES_SAMPLE_RATE;
			service.init();

			const span = service.startInactiveSpan({ name: 'test-span' });

			expect(span).toBeNull();
			expect(Sentry.startInactiveSpan).not.toHaveBeenCalled();
		});

		it('should treat a zero trace sample rate as disabled', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			process.env.SENTRY_TRACES_SAMPLE_RATE = '0';
			service.init();

			expect(service.isTracingEnabled()).toBe(false);
			expect(service.startInactiveSpan({ name: 'test-span' })).toBeNull();
			expect(Sentry.startInactiveSpan).not.toHaveBeenCalled();
		});

		it('should start inactive span when tracing is enabled', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			process.env.SENTRY_TRACES_SAMPLE_RATE = '1';
			service.init();

			const span = service.startInactiveSpan({ name: 'test-span', op: 'test' });

			expect(span).toBeDefined();
			expect(Sentry.startInactiveSpan).toHaveBeenCalledWith(
				expect.objectContaining({ name: 'test-span', op: 'test' }),
			);
		});

		it('should return active span when tracing is enabled', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			process.env.SENTRY_TRACES_SAMPLE_RATE = '1';
			service.init();

			const span = service.getActiveSpan();

			expect(span).toBeDefined();
			expect(Sentry.getActiveSpan).toHaveBeenCalledTimes(1);
		});

		it('should execute callback directly when withActiveSpan receives no span', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			process.env.SENTRY_TRACES_SAMPLE_RATE = '1';
			service.init();

			const callback = jest.fn(() => 'ok');
			const result = service.withActiveSpan(null, callback);

			expect(result).toBe('ok');
			expect(callback).toHaveBeenCalledTimes(1);
			expect(Sentry.withActiveSpan).not.toHaveBeenCalled();
		});

		it('should execute callback inside Sentry.withActiveSpan when tracing is enabled', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			process.env.SENTRY_TRACES_SAMPLE_RATE = '1';
			service.init();

			const span = service.startInactiveSpan({ name: 'test-span' });
			const callback = jest.fn(() => 'ok');
			const result = service.withActiveSpan(span, callback);

			expect(result).toBe('ok');
			expect(Sentry.withActiveSpan).toHaveBeenCalledTimes(1);
			expect(Sentry.withActiveSpan).toHaveBeenCalledWith(span, expect.any(Function));
		});

		it('should end span safely', () => {
			const span = { end: jest.fn() };

			service.endSpan(span);

			expect(span.end).toHaveBeenCalledTimes(1);
		});

		it('should execute callback directly when tracing is disabled', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			delete process.env.SENTRY_TRACES_SAMPLE_RATE;
			service.init();

			const callback = jest.fn(() => 'ok');
			const result = service.withSpan({ name: 'test-span' }, callback);

			expect(result).toBe('ok');
			expect(callback).toHaveBeenCalledTimes(1);
			expect(Sentry.startSpan).not.toHaveBeenCalled();
		});

		it('should execute callback inside Sentry.startSpan when tracing is enabled', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			process.env.SENTRY_TRACES_SAMPLE_RATE = '1';
			service.init();

			const callback = jest.fn(() => 'ok');
			const result = service.withSpan({ name: 'test-span', op: 'test' }, callback);

			expect(result).toBe('ok');
			expect(Sentry.startSpan).toHaveBeenCalledTimes(1);
			expect(Sentry.startSpan).toHaveBeenCalledWith(
				expect.objectContaining({ name: 'test-span', op: 'test' }),
				expect.any(Function),
			);
		});

		it('should execute callback inside Sentry.startSpanManual when tracing is enabled', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			process.env.SENTRY_TRACES_SAMPLE_RATE = '1';
			service.init();

			const callback = jest.fn(() => 'ok');
			const result = service.withManualSpan({ name: 'test-span' }, callback);

			expect(result).toBe('ok');
			expect(Sentry.startSpanManual).toHaveBeenCalledTimes(1);
		});
	});


	describe('profiling configuration', () => {
		it('isProfilingEnabled() should return true when both tracing and profiling are enabled', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			process.env.SENTRY_TRACES_SAMPLE_RATE = '1';
			process.env.SENTRY_PROFILE_SESSION_SAMPLE_RATE = '1';
			service.init();

			expect(service.isProfilingEnabled()).toBe(true);
		});

		it('isProfilingEnabled() should return false when profiling is not configured', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			process.env.SENTRY_TRACES_SAMPLE_RATE = '1';
			delete process.env.SENTRY_PROFILE_SESSION_SAMPLE_RATE;
			service.init();

			expect(service.isProfilingEnabled()).toBe(false);
		});

		it('treats a zero profile sample rate as disabled', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			process.env.SENTRY_TRACES_SAMPLE_RATE = '1';
			process.env.SENTRY_PROFILE_SESSION_SAMPLE_RATE = '0';
			service.init();

			expect(service.isProfilingEnabled()).toBe(false);
			const initCall = Sentry.init.mock.calls[0][0];
			expect(initCall.profileSessionSampleRate).toBeUndefined();
			expect(initCall.profileLifecycle).toBeUndefined();
			expect(initCall.integrations(['default-integration'])).toEqual([
				'default-integration',
				'console-logging-integration',
			]);
		});

		it('isProfilingEnabled() should return false when tracing is disabled', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			delete process.env.SENTRY_TRACES_SAMPLE_RATE;
			delete process.env.SENTRY_PROFILE_SESSION_SAMPLE_RATE;
			service.init();

			expect(service.isProfilingEnabled()).toBe(false);
		});

		it('should call Sentry.init with profileSessionSampleRate and profileLifecycle when both tracing and profiling are configured', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			process.env.SENTRY_TRACES_SAMPLE_RATE = '1';
			process.env.SENTRY_PROFILE_SESSION_SAMPLE_RATE = '0.5';
			service.init();

			const initCall = Sentry.init.mock.calls[0][0];
			expect(initCall.profileSessionSampleRate).toBe(0.5);
			expect(initCall.profileLifecycle).toBe('trace');
		});

		it('should not set profileSessionSampleRate or profileLifecycle when profiling is not configured', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			process.env.SENTRY_TRACES_SAMPLE_RATE = '1';
			delete process.env.SENTRY_PROFILE_SESSION_SAMPLE_RATE;
			service.init();

			const initCall = Sentry.init.mock.calls[0][0];
			expect(initCall.profileSessionSampleRate).toBeUndefined();
			expect(initCall.profileLifecycle).toBeUndefined();
		});

		it('should not set profileSessionSampleRate or profileLifecycle when tracing is disabled but profiling is set', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			delete process.env.SENTRY_TRACES_SAMPLE_RATE;
			process.env.SENTRY_PROFILE_SESSION_SAMPLE_RATE = '1';
			service.init();

			const initCall = Sentry.init.mock.calls[0][0];
			expect(initCall.profileSessionSampleRate).toBeUndefined();
			expect(initCall.profileLifecycle).toBeUndefined();
		});
	});

	describe('Sanitization and Tag Enrichment (GH-340)', () => {
		it('should sanitize sensitive tokens, bot tokens, GreenAPI URLs, and chat IDs from strings', () => {
			const rawMessage = 'Error sending to bot123456:ABC-DEF1234ghIkl-zyx57 via https://api.green-api.com/waInstance1101/sendMessage/secret-token for chat 56912345678@c.us with token=secret123';
			const sanitized = service._sanitizeString(rawMessage);

			expect(sanitized).not.toContain('ABC-DEF1234ghIkl-zyx57');
			expect(sanitized).not.toContain('secret-token');
			expect(sanitized).not.toContain('56912345678@c.us');
			expect(sanitized).not.toContain('secret123');
			expect(sanitized).toContain('bot[REDACTED]');
			expect(sanitized).toContain('waInstance1101/sendMessage/[REDACTED]');
			expect(sanitized).toContain('[REDACTED_CHAT_ID]');
			expect(sanitized).toContain('token=[REDACTED]');
		});

		it('should recursively sanitize object fields with sensitive keys', () => {
			const input = {
				endpoint: '/api/webhook/message',
				whatsappChatId: '56912345678@c.us',
				apiKey: 'my-api-key',
				details: {
					token: 'secret-token',
					safeField: 'normal value',
				},
			};

			const sanitized = service._sanitizeObject(input);
			expect(sanitized).toEqual({
				endpoint: '/api/webhook/message',
				whatsappChatId: '[REDACTED]',
				apiKey: '[REDACTED]',
				details: {
					token: '[REDACTED]',
					safeField: 'normal value',
				},
			});
		});

		it('should enrich tags with endpoint, status_code, provider, and trace_id when available', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			process.env.SENTRY_TRACES_SAMPLE_RATE = '1.0';
			service.init();

			const activeSpanMock = {
				spanContext: () => ({ traceId: 'trace-12345', spanId: 'span-67890' }),
			};
			Sentry.getActiveSpan = jest.fn().mockReturnValue(activeSpanMock);

			service.captureExternalFailure({
				channel: 'whatsapp',
				external: {
					provider: 'whatsapp-greenapi',
					attemptCount: 3,
					durationMs: 450,
					lastErrorMessage: 'GreenAPI 500: Internal Server Error token=123',
					lastErrorCode: 500,
				},
				http: {
					endpoint: '/api/webhook/message',
					method: 'POST',
					statusCode: 500,
				},
			});

			expect(Sentry.captureException).toHaveBeenCalledTimes(1);
			const [exception, scope] = Sentry.captureException.mock.calls[0];

			expect(exception.message).toContain('External failure: whatsapp-greenapi after 3 attempt(s) - GreenAPI 500: Internal Server Error token=[REDACTED]');
			expect(scope.tags).toMatchObject({
				channel: 'whatsapp',
				provider: 'whatsapp-greenapi',
				endpoint: '/api/webhook/message',
				status_code: '500',
				provider_status_code: '500',
				trace_id: 'trace-12345',
				span_id: 'span-67890',
			});
		});

		it('should promote http.requestId and extra.requestId to request_id tag when available', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			service.init();

			service.captureRuntimeError({
				channel: 'http-alert',
				error: new Error('Alert handling failed'),
				http: {
					endpoint: '/api/webhook/alert',
					method: 'POST',
					statusCode: 500,
					requestId: 'req-http-tag-123',
				},
			});

			expect(Sentry.captureException).toHaveBeenCalledTimes(1);
			const [, scopeHttp] = Sentry.captureException.mock.calls[0];
			expect(scopeHttp.tags).toMatchObject({
				channel: 'http-alert',
				endpoint: '/api/webhook/alert',
				request_id: 'req-http-tag-123',
			});

			Sentry.captureException.mockClear();

			service.captureRuntimeError({
				channel: 'http-alert',
				error: new Error('Alert extra failed'),
				extra: {
					requestId: 'req-extra-tag-456',
				},
			});

			expect(Sentry.captureException).toHaveBeenCalledTimes(1);
			const [, scopeExtra] = Sentry.captureException.mock.calls[0];
			expect(scopeExtra.tags).toMatchObject({
				channel: 'http-alert',
				request_id: 'req-extra-tag-456',
			});
		});
	});

	describe('captureFirestoreWriteMetric', () => {
		it('should record firestore_writes count metric when sentry is enabled', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			service.init();

			service.captureFirestoreWriteMetric({ domain: 'alerts', status: 'success' });

			expect(Sentry.metrics.count).toHaveBeenCalledWith('firestore_writes', 1, {
				attributes: {
					domain: 'alerts',
					status: 'success',
				},
			});
		});

		it('should handle failure status and fallback domain', () => {
			process.env.ENABLE_SENTRY = 'true';
			process.env.SENTRY_DSN = 'https://key@sentry.io/123';
			service.init();

			service.captureFirestoreWriteMetric({ domain: '', status: 'failure' });

			expect(Sentry.metrics.count).toHaveBeenCalledWith('firestore_writes', 1, {
				attributes: {
					domain: 'unknown',
					status: 'failure',
				},
			});
		});

		it('should do nothing when sentry is disabled', () => {
			service.captureFirestoreWriteMetric({ domain: 'alerts', status: 'success' });
			expect(Sentry.metrics.count).not.toHaveBeenCalled();
		});
	});
});

