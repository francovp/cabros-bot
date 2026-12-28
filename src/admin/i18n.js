'use strict';

/* global module, window, document, globalThis, URLSearchParams */

(function exposeI18n(root, factory) {
	const api = factory();

	if (typeof module === 'object' && module.exports) {
		module.exports = api;
	}

	root.CabrosAdminI18n = api;
	root.i18n = api;
}(typeof window === 'undefined' ? globalThis : window, () => {
	const SUPPORTED_LOCALES = ['en', 'es'];
	const DEFAULT_LOCALE = 'en';

	const en = {
		// Shell & Navigation
		'shell.brand': 'Cabros Bot',
		'shell.operations': 'Operations',
		'shell.workspace': 'Workspace',
		'shell.sidebarNote': 'Workspace · Cabros Bot',
		'shell.operatorWorkspace': 'Operator workspace',
		'shell.topbarTitle': 'Your operations, at a glance',
		'shell.collapseSidebar': 'Collapse sidebar',
		'shell.expandSidebar': 'Expand sidebar',
		'shell.clearKey': 'Clear key',
		'shell.skipToWorkspace': 'Skip to workspace',
		'shell.viewSuffix': 'view',

		// Nav button labels
		'nav.overview': 'Overview',
		'nav.status': 'Status',
		'nav.diagnostics': 'Diagnostics',
		'nav.alerts': 'Alerts',
		'nav.analytics': 'Analytics',
		'nav.feedback': 'Feedback',
		'nav.outcomes': 'Outcomes',
		'nav.presets': 'Presets',
		'nav.subscribers': 'Subscribers',
		'nav.jobs': 'Jobs',
		'nav.orders': 'Orders',
		'nav.analysis': 'Analysis',
		'nav.symbolAnalysis': 'Symbol analysis',
		'nav.trading': 'Trading',
		'nav.newsMonitor': 'News monitor',
		'nav.whatChanged': 'What changed',
		'nav.playground': 'Operations',

		// Nav group labels
		'navGroup.tradingDesk': 'Trading Desk',
		'navGroup.signals': 'Signals & Intelligence',
		'navGroup.operations': 'Operations',

		// Theme selector
		'theme.label': 'Theme',
		'theme.auto': 'Theme: Auto',
		'theme.light': 'Theme: Light',
		'theme.dark': 'Theme: Dark',

		// Trading telemetry strip
		'telemetry.label': 'Trading telemetry',
		'telemetry.env': 'Env',
		'telemetry.active': 'ACTIVE',
		'telemetry.paused': 'PAUSED',
		'telemetry.blocked': 'BLOCKED',
		'telemetry.ambiguous': 'Ambiguous: {count}',

		// Section View Titles
		'views.overview': 'Overview',
		'views.operationalOverview': 'Operational overview',
		'views.status': 'Status',
		'views.diagnostics': 'Diagnostics',
		'views.trading': 'Trading',
		'views.alerts': 'Alerts',
		'views.analytics': 'Analytics',
		'views.feedback': 'Feedback',
		'views.outcomes': 'Outcomes',
		'views.presets': 'Presets',
		'views.subscribers': 'Subscribers',
		'views.jobs': 'Jobs',
		'views.orders': 'Orders',
		'views.analysis': 'Analysis',
		'views.symbolAnalysis': 'Symbol analysis',
		'views.newsMonitor': 'News monitor',
		'views.whatChanged': 'What changed',
		'views.playground': 'Playground',

		// Auth card
		'auth.eyebrow': 'Authentication',
		'auth.adminSignIn': 'Admin sign-in',
		'auth.email': 'Email',
		'auth.password': 'Password',
		'auth.signIn': 'Sign in',
		'auth.signOut': 'Sign out',
		'auth.checkingConfig': 'Checking sign-in configuration…',
		'auth.checkingAuth': 'Checking authentication…',
		'auth.sessionAccess': 'Session access',
		'auth.sessionOnly': 'Session-only',
		'auth.apiKey': 'API key',
		'auth.useKeyForSession': 'Use key for this session',
		'auth.firebaseUnavailable': 'Firebase sign-in is unavailable',
		'auth.signedInAs': 'Signed in as {user}.',
		'auth.signInToContinue': 'Sign in to continue.',
		'auth.signInRequired': 'Sign in required.',
		'auth.unauthorized': 'This account is not authorized for the admin console.',
		'auth.unableToVerify': 'Unable to verify the signed-in account.',

		// SSE Stream
		'sse.offline': 'Offline',
		'sse.live': 'Live',
		'sse.connecting': 'Connecting…',

		// Common Actions
		'actions.cancel': 'Cancel',
		'actions.retry': 'Retry',
		'actions.refresh': 'Refresh',
		'actions.export': 'Export',
		'actions.replay': 'Replay',
		'actions.acknowledge': 'Acknowledge',
		'actions.cancelJob': 'Cancel job',
		'actions.retryJob': 'Retry job',
		'actions.retryFailed': 'Retry failed items',
		'actions.retrySubmission': 'Retry submission',
		'actions.refreshStatus': 'Refresh status',
		'actions.refreshReport': 'Refresh report',
		'actions.refreshDashboard': 'Refresh dashboard',
		'actions.refreshTrading': 'Refresh trading data',
		'actions.exportAlerts': 'Export alerts',
		'actions.exportSelected': 'Export selected',
		'actions.replayAlert': 'Replay alert',
		'actions.replaySelected': 'Replay selected',
		'actions.runPreset': 'Run preset',
		'actions.deletePreset': 'Delete preset',
		'actions.runSelfTest': 'Run self-test',
		'actions.copyDetails': 'Copy details',
		'actions.clearFilters': 'Clear filters',
		'actions.prevPage': 'Previous page',
		'actions.nextPage': 'Next page',

		// Empty and Error States
		'empty.noMeasurements': 'No measurements found',
		'empty.noDeliveryChannels': 'No delivery channels reported.',
		'empty.checkingAuth': 'Checking authentication…',
		'empty.firebaseUnavailable': 'Firebase sign-in is unavailable',
		'empty.firebaseUnavailableDetail': 'Firebase sign-in is unavailable. Ask an administrator to configure it.',
		'empty.noDependencies': 'No dependencies reported.',
		'empty.noDependenciesMatch': 'No dependencies match these filters.',
		'empty.noFeatureFlags': 'No feature flags are enabled.',
		'empty.enterApiKeyForStatus': 'Enter an API key to load live status.',
		'empty.noStoredAlerts': 'No stored alerts match these filters.',
		'empty.noRecordedOutcomes': 'No recorded outcomes match these filters.',
		'empty.noScannerPresets': 'No scanner presets found.',
		'empty.noAlertSubscribers': 'No alert subscribers found.',
		'empty.noRecentJobs': 'No recent jobs found.',
		'empty.noRecentOrders': 'No recent orders found.',
		'empty.noOpenPositions': 'No open positions recorded.',
		'empty.noOrderMutations': 'No order mutations recorded yet.',
		'empty.noEvents': 'No events yet — connect a key or sign in to stream.',
		'empty.loadingContract': 'Loading API contract…',
		'empty.requestInProgress': 'Request in progress…',
		'empty.statusUnavailable': 'Status unavailable.',
		'empty.statusUnavailableDetail': 'Status unavailable. Check the API key and service logs.',

		// Status Row Labels
		'status.ready': 'Ready',
		'status.degraded': 'Degraded',
		'status.unconfigured': 'Unconfigured',
		'status.disabled': 'Disabled',
		'status.misconfigured': 'Needs attention',
		'status.unknown': 'Unknown',
		'status.attention': 'Needs attention',
		'status.all': 'All statuses',
		'status.eyebrow': 'Runtime status',
		'status.description': 'Inspect dependency readiness, delivery channels and worker health.',
		'status.searchPlaceholder': 'Name, provider or status',
		'status.deliveryChannels': 'Delivery channels',
		'status.dependencyFilters': 'Dependency filters',
		'status.dependencyHealth': 'Dependency health',
		'status.enabledCapabilities': 'Enabled capabilities',
		'status.waitingLive': 'Waiting for live status…',
		'status.loadingLive': 'Loading live status…',
		'status.noResponse': 'No status response yet.',
		'status.responseDetails': 'Response details',

		// Filter Form Labels & Time-Window Copy
		'filters.from': 'From',
		'filters.to': 'To',
		'filters.limit': 'Limit',
		'filters.source': 'Source',
		'filters.enriched': 'Enriched',
		'filters.allAlerts': 'All alerts',
		'filters.enrichedOnly': 'Enriched only',
		'filters.notEnriched': 'Not enriched',
		'filters.allSources': 'All sources',
		'filters.before': 'Before cursor',
		'filters.beforeCursor': 'Before cursor',
		'filters.activeFilters': 'Active filters: {filters}',
		'filters.activeFiltersNone': 'Active filters: none',
		'filters.searchDependencies': 'Search dependencies',
		'filters.filterByStatus': 'Filter by status',
		'filters.allStatuses': 'All statuses',
		'filters.allWindows': 'All windows',
		'filters.pending': 'Pending',
		'filters.evaluated': 'Evaluated',
		'filters.unavailable': 'Unavailable',
		'filters.last24h': 'Last 24h',
		'filters.customRange': 'Custom range',

		// Literal string aliases for direct t(literal) calls
		'No measurements found': 'No measurements found',
		'No delivery channels reported.': 'No delivery channels reported.',
		'Checking authentication…': 'Checking authentication…',
		'Firebase sign-in is unavailable': 'Firebase sign-in is unavailable',
		'Firebase sign-in is unavailable. Ask an administrator to configure it.': 'Firebase sign-in is unavailable. Ask an administrator to configure it.',
		'Status unavailable.': 'Status unavailable.',
		'Status unavailable. Check the API key and service logs.': 'Status unavailable. Check the API key and service logs.',
		'No dependencies reported.': 'No dependencies reported.',
		'No dependencies match these filters.': 'No dependencies match these filters.',
		'No feature flags are enabled.': 'No feature flags are enabled.',
		'Enter an API key to load live status.': 'Enter an API key to load live status.',
		'No stored alerts match these filters.': 'No stored alerts match these filters.',
		'No recorded outcomes match these filters.': 'No recorded outcomes match these filters.',
		'No scanner presets found.': 'No scanner presets found.',
		'No alert subscribers found.': 'No alert subscribers found.',
		'No recent jobs found.': 'No recent jobs found.',
		'No recent orders found.': 'No recent orders found.',
		'No open positions recorded.': 'No open positions recorded.',
		'No order mutations recorded yet.': 'No order mutations recorded yet.',
		'No events yet — connect a key or sign in to stream.': 'No events yet — connect a key or sign in to stream.',
		'Loading API contract…': 'Loading API contract…',
		'Request in progress…': 'Request in progress…',
		'Waiting for live status…': 'Waiting for live status…',
		'Loading live status…': 'Loading live status…',
		'No status response yet.': 'No status response yet.',
		'Response details': 'Response details',
		'Sign in to continue.': 'Sign in to continue.',
		'Sign in required.': 'Sign in required.',
		'This account is not authorized for the admin console.': 'This account is not authorized for the admin console.',
		'Unable to verify the signed-in account.': 'Unable to verify the signed-in account.',
		'Previous page': 'Previous page',
		'Next page': 'Next page',
		'Clear filters': 'Clear filters',
		'Refresh dashboard': 'Refresh dashboard',
		'Refresh report': 'Refresh report',
		'Run self-test': 'Run self-test',
		'Copy details': 'Copy details',
		'Operational overview': 'Operational overview',
		'Limit': 'Limit',
		'Before cursor': 'Before cursor',
		'From': 'From',
		'To': 'To',
		'Source': 'Source',
		'Enriched': 'Enriched',
		'Symbol': 'Symbol',
		'Exchange': 'Exchange',
		'Status': 'Status',
		'Window': 'Window',
		'All alerts': 'All alerts',
		'Enriched only': 'Enriched only',
		'Not enriched': 'Not enriched',
		'All sources': 'All sources',
		'All statuses': 'All statuses',
		'All windows': 'All windows',
		'Pending': 'Pending',
		'Evaluated': 'Evaluated',
		'Unavailable': 'Unavailable',
		'Active filters: none': 'Active filters: none',
		'Ready': 'Ready',
		'Disabled': 'Disabled',
		'Degraded': 'Degraded',
		'Unconfigured': 'Unconfigured',
		'Needs attention': 'Needs attention',
		'Unknown': 'Unknown',

		// Release notes ("What changed")
		'releaseNotes.eyebrow': 'Release notes',
		'releaseNotes.subtitle': 'Recent merged changes grouped by UTC day, with type and breaking-change filters.',
		'releaseNotes.sinceLabel': 'Since',
		'releaseNotes.windowLabel': 'Window',
		'releaseNotes.window100': '100 entries',
		'releaseNotes.window50': '50 entries',
		'releaseNotes.apply': 'Apply',
		'releaseNotes.notGenerated': 'No changelog.json generated yet. Run pnpm run build:changelog to populate release notes.',
		'releaseNotes.unavailableReason': 'Changelog unavailable ({reason}). Run pnpm run build:changelog to regenerate.',
		'releaseNotes.versionLabel': 'Version',
		'releaseNotes.entriesLabel': 'Entries shown',
		'releaseNotes.breakingLabel': 'Breaking',
		'releaseNotes.daysLabel': 'Days',
		'releaseNotes.empty': 'No release-note entries match the current filters.',

		// Orders & Execution Desk (#1688)
		'orders.title': 'Orders & Execution Desk',
		'orders.subtitle': 'Inspect open orders, active OTOCO brackets, execution history, reconciliation queue, and pre-trade previews.',
		'orders.tab.open': 'Pending / Open Orders',
		'orders.tab.brackets': 'Active OTOCO Brackets',
		'orders.tab.history': 'Executed & Audit Trail',
		'orders.tab.reconciliation': 'Reconciliation Queue',
		'orders.tab.ticket': 'Order & Bracket Ticket',
		'orders.action.refresh': 'Refresh',
		'orders.action.applyFilters': 'Apply filters',
		'orders.action.observe': 'Inspect (observation)',
		'orders.action.cancel': 'Cancel Order',
		'orders.action.cancelBracket': 'Cancel Bracket Entry',
		'orders.action.confirmCancel': 'Confirm Cancel',
		'orders.action.dismiss': 'Dismiss',
		'orders.action.inspect': 'Inspect',
		'orders.action.resolve': 'Resolve Reservation',
		'orders.action.confirmResolve': 'Confirm Resolution',
		'orders.action.preview': 'Preview Slippage & Cost',
		'orders.action.loadMore': 'Load older entries',
		'orders.filter.symbol': 'Symbol',
		'orders.filter.symbolPlaceholder': 'All symbols (e.g. BTCUSDT)',
		'orders.filter.side': 'Side',
		'orders.filter.sideAll': 'All sides',
		'orders.filter.status': 'Status',
		'orders.filter.environment': 'Environment',
		'orders.filter.from': 'From (ISO)',
		'orders.filter.to': 'To (ISO)',
		'orders.filter.limit': 'Limit',
		'orders.open.empty': 'No open orders found.',
		'orders.open.partialErrors': 'Partial query errors ({count} symbol(s))',
		'orders.open.filledProgress': 'Filled {executed} / {orig} ({pct}%)',
		'orders.open.noIdentifier': 'Cannot cancel: missing orderId and clientOrderId.',
		'orders.brackets.empty': 'No active OTOCO brackets found.',
		'orders.brackets.levels': 'Entry / Take-Profit / Stop-Loss',
		'orders.brackets.rr': 'Implied R:R',
		'orders.brackets.ttl': 'Entry TTL',
		'orders.brackets.ttlExpired': 'Expired',
		'orders.brackets.pendingFillReconcile': 'Pending fill reconcile',
		'orders.brackets.noCancelId': 'No resting entry orderId/clientOrderId available to cancel via DELETE /api/trading/binance/orders.',
		'orders.observation.banner': 'Read-only observation: reconciled: false · persisted: false',
		'orders.observation.notFound': '404 ORDER_LIST_NOT_FOUND — non-authoritative evidence only. Never release or replay automatically.',
		'orders.observation.unavailable': 'Observation query unavailable or timed out (retryable).',
		'orders.history.sectionOrders': 'Binance order history & single-order lookup',
		'orders.history.sectionAudit': 'Durable order audit trail',
		'orders.history.auditEmpty': 'No audit trail entries found.',
		'orders.history.payloadToggle': 'Sanitized payload',
		'orders.reconciliation.empty': 'No indeterminate reservations awaiting reconciliation.',
		'orders.reconciliation.detailTitle': 'Reservation detail',
		'orders.reconciliation.reservationId': 'Reservation ID',
		'orders.reconciliation.inspectReservation': 'Inspect reservation',
		'orders.reconciliation.invalidReservationId': 'Invalid reservation ID.',
		'orders.reconciliation.resolveTitle': 'Resolve ambiguous reservation',
		'orders.reconciliation.resolvedAs': 'Outcome',
		'orders.reconciliation.orderId': 'Order ID (optional positive integer)',
		'orders.reconciliation.notes': 'Operator notes',
		'orders.reconciliation.confirmPrompt': 'Confirm resolution as "{outcome}" for reservation {id}?',
		'orders.reconciliation.invalidOrderId': 'orderId must be a positive integer.',
		'orders.reconciliation.invalidOutcome': 'Select placed or not_placed.',
		'orders.cancel.confirmPrompt': 'Cancel {symbol} ({ref})? This sends DELETE /api/trading/binance/orders.',
		'orders.confirm.regionLabel': 'Confirm action for {target}',
		'orders.confirm.invalidated.order_changed': 'Confirmation canceled because the order state changed. Review the updated order and confirm again.',
		'orders.confirm.invalidated.order_removed': 'Confirmation canceled because the order is no longer in the open orders snapshot.',
		'orders.confirm.invalidated.bracket_changed': 'Confirmation canceled because the bracket state changed. Review the updated bracket and confirm again.',
		'orders.confirm.invalidated.bracket_removed': 'Confirmation canceled because the bracket is no longer in the active brackets snapshot.',
		'orders.confirm.invalidated.reservation_changed': 'Confirmation canceled because the reservation state changed. Review the updated reservation and confirm again.',
		'orders.confirm.invalidated.reservation_removed': 'Confirmation canceled because the reservation is no longer awaiting reconciliation.',
		'orders.confirm.invalidated.environment_changed': 'Confirmation canceled because the active execution environment changed.',
		'orders.confirm.invalidated.role_changed': 'Confirmation canceled because your operator permissions changed.',
		'orders.confirm.invalidated.refresh_failed': 'Confirmation canceled because the latest snapshot refresh failed.',
		'orders.confirm.invalidated.snapshot_stale': 'Confirmation canceled because the snapshot became stale. Refresh before confirming.',
		'orders.confirm.invalidated.auth_changed': 'Confirmation canceled because authentication state changed.',
		'orders.confirm.invalidated.inputs_changed': 'Confirmation canceled because the form inputs changed. Review and confirm again.',
		'orders.rbac.viewerReadOnly': 'Read-only view (admin.viewer). Mutations require admin.operator.',
		'orders.rbac.operatorRequired': 'Requires admin.operator role',
		'orders.preview.title': 'Pre-trade slippage & cost preview',
		'orders.preview.entryLegNote': 'Preview estimates the LIMIT entry leg only (never submits an order).',
		'orders.preview.empty': 'No preview requested yet.',
		'orders.preview.expiresAt': 'Expires at',
		'orders.preview.fingerprint': 'Fingerprint',
		'orders.preview.effectivePrice': 'Effective price',
		'orders.preview.feeEstimate': 'Estimated fee',
		'orders.preview.slippage': 'Slippage',
		'orders.preview.constraints': 'Exchange filter flags',
		'orders.sse.live': 'Live SSE sync active',
		'orders.sse.disconnected': 'SSE unavailable',
		'orders.sse.lastEvent': 'Last sync: {event}',
		'orders.sse.connecting': 'SSE connecting…',
		'orders.sse.reconnecting': 'SSE reconnecting…',
		'orders.sse.connected': 'SSE connected',
		'orders.sse.snapshotCurrent': 'Snapshot current',
		'orders.sse.snapshotStale': 'Snapshot stale ({reason})',
		'orders.sse.snapshotPending': 'Snapshot loading…',
		'orders.sse.lastGet': 'Last GET: {time}',
		'orders.sse.lastSse': 'Last SSE: {event} ({time})',
		'orders.sse.reasonDisconnected': 'SSE disconnected',
		'orders.sse.reasonConnecting': 'SSE reconnecting',
		'orders.sse.reasonRefreshFailed': 'refresh failed',
		'orders.sse.reasonAwaitingResync': 'resync pending',
	};

	const es = {
		// Shell & Navigation
		'shell.brand': 'Cabros Bot',
		'shell.operations': 'Operaciones',
		'shell.workspace': 'Espacio de trabajo',
		'shell.sidebarNote': 'Espacio de trabajo · Cabros Bot',
		'shell.operatorWorkspace': 'Espacio de trabajo del operador',
		'shell.topbarTitle': 'Tus operaciones, de un vistazo',
		'shell.collapseSidebar': 'Colapsar barra lateral',
		'shell.expandSidebar': 'Expandir barra lateral',
		'shell.clearKey': 'Borrar clave',
		'shell.skipToWorkspace': 'Saltar al espacio de trabajo',
		'shell.viewSuffix': 'vista',

		// Nav button labels
		'nav.overview': 'Resumen',
		'nav.status': 'Estado',
		'nav.diagnostics': 'Diagnósticos',
		'nav.alerts': 'Alertas',
		'nav.analytics': 'Analítica',
		'nav.feedback': 'Feedback',
		'nav.outcomes': 'Resultados',
		'nav.presets': 'Plantillas',
		'nav.subscribers': 'Suscriptores',
		'nav.jobs': 'Tareas',
		'nav.orders': 'Órdenes',
		'nav.analysis': 'Análisis',
		'nav.symbolAnalysis': 'Análisis de símbolo',
		'nav.trading': 'Trading',
		'nav.newsMonitor': 'Monitor de noticias',
		'nav.whatChanged': 'Novedades',
		'nav.playground': 'Operaciones',

		// Nav group labels
		'navGroup.tradingDesk': 'Mesa de Trading',
		'navGroup.signals': 'Señales e Inteligencia',
		'navGroup.operations': 'Operaciones',

		// Theme selector
		'theme.label': 'Tema',
		'theme.auto': 'Tema: Auto',
		'theme.light': 'Tema: Claro',
		'theme.dark': 'Tema: Oscuro',

		// Trading telemetry strip
		'telemetry.label': 'Telemetría de trading',
		'telemetry.env': 'Entorno',
		'telemetry.active': 'ACTIVO',
		'telemetry.paused': 'PAUSADO',
		'telemetry.blocked': 'BLOQUEADO',
		'telemetry.ambiguous': 'Ambiguas: {count}',

		// Section View Titles
		'views.overview': 'Resumen',
		'views.operationalOverview': 'Resumen operativo',
		'views.status': 'Estado',
		'views.diagnostics': 'Diagnósticos',
		'views.trading': 'Trading',
		'views.alerts': 'Alertas',
		'views.analytics': 'Analítica',
		'views.feedback': 'Feedback',
		'views.outcomes': 'Resultados',
		'views.presets': 'Plantillas',
		'views.subscribers': 'Suscriptores',
		'views.jobs': 'Tareas',
		'views.orders': 'Órdenes',
		'views.analysis': 'Análisis',
		'views.symbolAnalysis': 'Análisis de símbolo',
		'views.newsMonitor': 'Monitor de noticias',
		'views.whatChanged': 'Novedades',
		'views.playground': 'Área de pruebas',

		// Auth card
		'auth.eyebrow': 'Autenticación',
		'auth.adminSignIn': 'Inicio de sesión de administrador',
		'auth.email': 'Correo electrónico',
		'auth.password': 'Contraseña',
		'auth.signIn': 'Iniciar sesión',
		'auth.signOut': 'Cerrar sesión',
		'auth.checkingConfig': 'Comprobando configuración de inicio de sesión…',
		'auth.checkingAuth': 'Comprobando autenticación…',
		'auth.sessionAccess': 'Acceso de sesión',
		'auth.sessionOnly': 'Solo sesión',
		'auth.apiKey': 'Clave API',
		'auth.useKeyForSession': 'Usar clave para esta sesión',
		'auth.firebaseUnavailable': 'El inicio de sesión de Firebase no está disponible',
		'auth.signedInAs': 'Sesión iniciada como {user}.',
		'auth.signInToContinue': 'Inicia sesión para continuar.',
		'auth.signInRequired': 'Inicio de sesión requerido.',
		'auth.unauthorized': 'Esta cuenta no está autorizada para la consola de administración.',
		'auth.unableToVerify': 'No se pudo verificar la cuenta iniciada.',

		// SSE Stream
		'sse.offline': 'Desconectado',
		'sse.live': 'En vivo',
		'sse.connecting': 'Conectando…',

		// Common Actions
		'actions.cancel': 'Cancelar',
		'actions.retry': 'Reintentar',
		'actions.refresh': 'Actualizar',
		'actions.export': 'Exportar',
		'actions.replay': 'Repetir',
		'actions.acknowledge': 'Confirmar',
		'actions.cancelJob': 'Cancelar tarea',
		'actions.retryJob': 'Reintentar tarea',
		'actions.retryFailed': 'Reintentar elementos fallidos',
		'actions.retrySubmission': 'Reintentar envío',
		'actions.refreshStatus': 'Actualizar estado',
		'actions.refreshReport': 'Actualizar reporte',
		'actions.refreshDashboard': 'Actualizar panel',
		'actions.refreshTrading': 'Actualizar datos de trading',
		'actions.exportAlerts': 'Exportar alertas',
		'actions.exportSelected': 'Exportar seleccionados',
		'actions.replayAlert': 'Repetir alerta',
		'actions.replaySelected': 'Repetir seleccionadas',
		'actions.runPreset': 'Ejecutar plantilla',
		'actions.deletePreset': 'Eliminar plantilla',
		'actions.runSelfTest': 'Ejecutar autodiagnóstico',
		'actions.copyDetails': 'Copiar detalles',
		'actions.clearFilters': 'Limpiar filtros',
		'actions.prevPage': 'Página anterior',
		'actions.nextPage': 'Página siguiente',

		// Empty and Error States
		'empty.noMeasurements': 'No se encontraron mediciones',
		'empty.noDeliveryChannels': 'No se reportaron canales de entrega.',
		'empty.checkingAuth': 'Comprobando autenticación…',
		'empty.firebaseUnavailable': 'El inicio de sesión de Firebase no está disponible',
		'empty.firebaseUnavailableDetail': 'El inicio de sesión de Firebase no está disponible. Pide a un administrador que lo configure.',
		'empty.noDependencies': 'No se reportaron dependencias.',
		'empty.noDependenciesMatch': 'Ninguna dependencia coincide con estos filtros.',
		'empty.noFeatureFlags': 'No hay banderas de características habilitadas.',
		'empty.enterApiKeyForStatus': 'Ingresa una clave API para cargar el estado en vivo.',
		'empty.noStoredAlerts': 'Ninguna alerta almacenada coincide con estos filtros.',
		'empty.noRecordedOutcomes': 'Ningún resultado registrado coincide con estos filtros.',
		'empty.noScannerPresets': 'No se encontraron plantillas de escaneo.',
		'empty.noAlertSubscribers': 'No se encontraron suscriptores de alertas.',
		'empty.noRecentJobs': 'No se encontraron tareas recientes.',
		'empty.noRecentOrders': 'No se encontraron órdenes recientes.',
		'empty.noOpenPositions': 'No hay posiciones abiertas registradas.',
		'empty.noOrderMutations': 'No se han registrado mutaciones de órdenes aún.',
		'empty.noEvents': 'Sin eventos aún — conecta una clave o inicia sesión para transmitir.',
		'empty.loadingContract': 'Cargando contrato de API…',
		'empty.requestInProgress': 'Solicitud en curso…',
		'empty.statusUnavailable': 'Estado no disponible.',
		'empty.statusUnavailableDetail': 'Estado no disponible. Revisa la clave API y los registros del servicio.',

		// Status Row Labels
		'status.ready': 'Listo',
		'status.degraded': 'Degradado',
		'status.unconfigured': 'No configurado',
		'status.disabled': 'Deshabilitado',
		'status.misconfigured': 'Requiere atención',
		'status.unknown': 'Desconocido',
		'status.attention': 'Requiere atención',
		'status.all': 'Todos los estados',
		'status.eyebrow': 'Estado de ejecución',
		'status.description': 'Inspecciona la disponibilidad de dependencias, canales de entrega y salud de los workers.',
		'status.searchPlaceholder': 'Nombre, proveedor o estado',
		'status.deliveryChannels': 'Canales de entrega',
		'status.dependencyFilters': 'Filtros de dependencias',
		'status.dependencyHealth': 'Salud de dependencias',
		'status.enabledCapabilities': 'Capacidades habilitadas',
		'status.waitingLive': 'Esperando estado en vivo…',
		'status.loadingLive': 'Cargando estado en vivo…',
		'status.noResponse': 'Sin respuesta de estado aún.',
		'status.responseDetails': 'Detalles de respuesta',

		// Filter Form Labels & Time-Window Copy
		'filters.from': 'Desde',
		'filters.to': 'Hasta',
		'filters.limit': 'Límite',
		'filters.source': 'Origen',
		'filters.enriched': 'Enriquecida',
		'filters.allAlerts': 'Todas las alertas',
		'filters.enrichedOnly': 'Solo enriquecidas',
		'filters.notEnriched': 'No enriquecidas',
		'filters.allSources': 'Todos los orígenes',
		'filters.before': 'Cursor anterior',
		'filters.beforeCursor': 'Cursor anterior',
		'filters.activeFilters': 'Filtros activos: {filters}',
		'filters.activeFiltersNone': 'Filtros activos: ninguno',
		'filters.searchDependencies': 'Buscar dependencias',
		'filters.filterByStatus': 'Filtrar por estado',
		'filters.allStatuses': 'Todos los estados',
		'filters.allWindows': 'Todas las ventanas',
		'filters.pending': 'Pendiente',
		'filters.evaluated': 'Evaluado',
		'filters.unavailable': 'No disponible',
		'filters.last24h': 'Últimas 24h',
		'filters.customRange': 'Rango personalizado',

		// Literal string aliases for direct t(literal) calls
		'No measurements found': 'No se encontraron mediciones',
		'No delivery channels reported.': 'No se reportaron canales de entrega.',
		'Checking authentication…': 'Comprobando autenticación…',
		'Firebase sign-in is unavailable': 'El inicio de sesión de Firebase no está disponible',
		'Firebase sign-in is unavailable. Ask an administrator to configure it.': 'El inicio de sesión de Firebase no está disponible. Pide a un administrador que lo configure.',
		'Status unavailable.': 'Estado no disponible.',
		'Status unavailable. Check the API key and service logs.': 'Estado no disponible. Revisa la clave API y los registros del servicio.',
		'No dependencies reported.': 'No se reportaron dependencias.',
		'No dependencies match these filters.': 'Ninguna dependencia coincide con estos filtros.',
		'No feature flags are enabled.': 'No hay banderas de características habilitadas.',
		'Enter an API key to load live status.': 'Ingresa una clave API para cargar el estado en vivo.',
		'No stored alerts match these filters.': 'Ninguna alerta almacenada coincide con estos filtros.',
		'No recorded outcomes match these filters.': 'Ningún resultado registrado coincide con estos filtros.',
		'No scanner presets found.': 'No se encontraron plantillas de escaneo.',
		'No alert subscribers found.': 'No se encontraron suscriptores de alertas.',
		'No recent jobs found.': 'No se encontraron tareas recientes.',
		'No recent orders found.': 'No se encontraron órdenes recientes.',
		'No open positions recorded.': 'No hay posiciones abiertas registradas.',
		'No order mutations recorded yet.': 'No se han registrado mutaciones de órdenes aún.',
		'No events yet — connect a key or sign in to stream.': 'Sin eventos aún — conecta una clave o inicia sesión para transmitir.',
		'Loading API contract…': 'Cargando contrato de API…',
		'Request in progress…': 'Solicitud en curso…',
		'Waiting for live status…': 'Esperando estado en vivo…',
		'Loading live status…': 'Cargando estado en vivo…',
		'No status response yet.': 'Sin respuesta de estado aún.',
		'Response details': 'Detalles de respuesta',
		'Sign in to continue.': 'Inicia sesión para continuar.',
		'Sign in required.': 'Inicio de sesión requerido.',
		'This account is not authorized for the admin console.': 'Esta cuenta no está autorizada para la consola de administración.',
		'Unable to verify the signed-in account.': 'No se pudo verificar la cuenta que inició sesión.',
		'Previous page': 'Página anterior',
		'Next page': 'Página siguiente',
		'Clear filters': 'Limpiar filtros',
		'Refresh dashboard': 'Actualizar panel',
		'Refresh report': 'Actualizar reporte',
		'Run self-test': 'Ejecutar autodiagnóstico',
		'Copy details': 'Copiar detalles',
		'Operational overview': 'Resumen operativo',
		'Limit': 'Límite',
		'Before cursor': 'Cursor anterior',
		'From': 'Desde',
		'To': 'Hasta',
		'Source': 'Origen',
		'Enriched': 'Enriquecida',
		'Symbol': 'Símbolo',
		'Exchange': 'Exchange',
		'Status': 'Estado',
		'Window': 'Ventana',
		'All alerts': 'Todas las alertas',
		'Enriched only': 'Solo enriquecidas',
		'Not enriched': 'No enriquecidas',
		'All sources': 'Todos los orígenes',
		'All statuses': 'Todos los estados',
		'All windows': 'Todas las ventanas',
		'Pending': 'Pendiente',
		'Evaluated': 'Evaluado',
		'Unavailable': 'No disponible',
		'Active filters: none': 'Filtros activos: ninguno',
		'Ready': 'Listo',
		'Disabled': 'Deshabilitado',
		'Degraded': 'Degradado',
		'Unconfigured': 'No configurado',
		'Needs attention': 'Requiere atención',
		'Unknown': 'Desconocido',

		// Release notes ("What changed")
		'releaseNotes.eyebrow': 'Notas de versión',
		'releaseNotes.subtitle': 'Cambios recientes agrupados por día UTC, con filtros por tipo y cambios incompatibles.',
		'releaseNotes.sinceLabel': 'Desde',
		'releaseNotes.windowLabel': 'Ventana',
		'releaseNotes.window100': '100 entradas',
		'releaseNotes.window50': '50 entradas',
		'releaseNotes.apply': 'Aplicar',
		'releaseNotes.notGenerated': 'Aún no se generó changelog.json. Ejecuta pnpm run build:changelog para poblar las notas de versión.',
		'releaseNotes.unavailableReason': 'Registro de cambios no disponible ({reason}). Ejecuta pnpm run build:changelog para regenerarlo.',
		'releaseNotes.versionLabel': 'Versión',
		'releaseNotes.entriesLabel': 'Entradas mostradas',
		'releaseNotes.breakingLabel': 'Incompatibles',
		'releaseNotes.daysLabel': 'Días',
		'releaseNotes.empty': 'Ninguna nota de versión coincide con los filtros actuales.',

		// Orders & Execution Desk (#1688)
		'orders.title': 'Mesa de Órdenes y Ejecución',
		'orders.subtitle': 'Inspecciona órdenes abiertas, brackets OTOCO activos, historial de ejecución, cola de reconciliación y vistas previas.',
		'orders.tab.open': 'Órdenes Pendientes / Abiertas',
		'orders.tab.brackets': 'Brackets OTOCO Activos',
		'orders.tab.history': 'Historial y Auditoría',
		'orders.tab.reconciliation': 'Cola de Reconciliación',
		'orders.tab.ticket': 'Ticket de Orden y Bracket',
		'orders.action.refresh': 'Actualizar',
		'orders.action.applyFilters': 'Aplicar filtros',
		'orders.action.observe': 'Inspeccionar (observación)',
		'orders.action.cancel': 'Cancelar Orden',
		'orders.action.cancelBracket': 'Cancelar Entrada de Bracket',
		'orders.action.confirmCancel': 'Confirmar Cancelación',
		'orders.action.dismiss': 'Cerrar',
		'orders.action.inspect': 'Inspeccionar',
		'orders.action.resolve': 'Resolver Reserva',
		'orders.action.confirmResolve': 'Confirmar Resolución',
		'orders.action.preview': 'Vista Previa de Slippage y Costo',
		'orders.action.loadMore': 'Cargar anteriores',
		'orders.filter.symbol': 'Símbolo',
		'orders.filter.symbolPlaceholder': 'Todos los símbolos (ej. BTCUSDT)',
		'orders.filter.side': 'Lado',
		'orders.filter.sideAll': 'Todos los lados',
		'orders.filter.status': 'Estado',
		'orders.filter.environment': 'Entorno',
		'orders.filter.from': 'Desde (ISO)',
		'orders.filter.to': 'Hasta (ISO)',
		'orders.filter.limit': 'Límite',
		'orders.open.empty': 'No se encontraron órdenes abiertas.',
		'orders.open.partialErrors': 'Errores parciales de consulta ({count} símbolo(s))',
		'orders.open.filledProgress': 'Ejecutado {executed} / {orig} ({pct}%)',
		'orders.open.noIdentifier': 'No se puede cancelar: falta orderId y clientOrderId.',
		'orders.brackets.empty': 'No se encontraron brackets OTOCO activos.',
		'orders.brackets.levels': 'Entrada / Take-Profit / Stop-Loss',
		'orders.brackets.rr': 'R:R implícito',
		'orders.brackets.ttl': 'TTL de entrada',
		'orders.brackets.ttlExpired': 'Expirado',
		'orders.brackets.pendingFillReconcile': 'Reconciliación de fill pendiente',
		'orders.brackets.noCancelId': 'No hay orderId/clientOrderId de entrada en espera para cancelar vía DELETE /api/trading/binance/orders.',
		'orders.observation.banner': 'Observación de solo lectura: reconciled: false · persisted: false',
		'orders.observation.notFound': '404 ORDER_LIST_NOT_FOUND — evidencia no autoritativa. Nunca liberes ni reintentes automáticamente.',
		'orders.observation.unavailable': 'Consulta de observación no disponible o agotada (reintentable).',
		'orders.history.sectionOrders': 'Historial de órdenes Binance y búsqueda individual',
		'orders.history.sectionAudit': 'Registro durable de auditoría de órdenes',
		'orders.history.auditEmpty': 'No se encontraron entradas de auditoría.',
		'orders.history.payloadToggle': 'Payload sanitizado',
		'orders.reconciliation.empty': 'No hay reservas indeterminadas pendientes de reconciliación.',
		'orders.reconciliation.detailTitle': 'Detalle de reserva',
		'orders.reconciliation.reservationId': 'ID de reserva',
		'orders.reconciliation.inspectReservation': 'Inspeccionar reserva',
		'orders.reconciliation.invalidReservationId': 'ID de reserva inválido.',
		'orders.reconciliation.resolveTitle': 'Resolver reserva ambigua',
		'orders.reconciliation.resolvedAs': 'Resultado',
		'orders.reconciliation.orderId': 'Order ID (entero positivo opcional)',
		'orders.reconciliation.notes': 'Notas del operador',
		'orders.reconciliation.confirmPrompt': '¿Confirmar resolución como "{outcome}" para la reserva {id}?',
		'orders.reconciliation.invalidOrderId': 'orderId debe ser un entero positivo.',
		'orders.reconciliation.invalidOutcome': 'Selecciona placed o not_placed.',
		'orders.cancel.confirmPrompt': '¿Cancelar {symbol} ({ref})? Esto envía DELETE /api/trading/binance/orders.',
		'orders.confirm.regionLabel': 'Confirmar acción para {target}',
		'orders.confirm.invalidated.order_changed': 'Confirmación cancelada porque cambió el estado de la orden. Revisa la orden actualizada y vuelve a confirmar.',
		'orders.confirm.invalidated.order_removed': 'Confirmación cancelada porque la orden ya no aparece en el snapshot de órdenes abiertas.',
		'orders.confirm.invalidated.bracket_changed': 'Confirmación cancelada porque cambió el estado del bracket. Revisa el bracket actualizado y vuelve a confirmar.',
		'orders.confirm.invalidated.bracket_removed': 'Confirmación cancelada porque el bracket ya no aparece en el snapshot de brackets activos.',
		'orders.confirm.invalidated.reservation_changed': 'Confirmación cancelada porque cambió el estado de la reserva. Revisa la reserva actualizada y vuelve a confirmar.',
		'orders.confirm.invalidated.reservation_removed': 'Confirmación cancelada porque la reserva ya no espera reconciliación.',
		'orders.confirm.invalidated.environment_changed': 'Confirmación cancelada porque cambió el entorno de ejecución activo.',
		'orders.confirm.invalidated.role_changed': 'Confirmación cancelada porque cambiaron tus permisos de operador.',
		'orders.confirm.invalidated.refresh_failed': 'Confirmación cancelada porque falló la última actualización del snapshot.',
		'orders.confirm.invalidated.snapshot_stale': 'Confirmación cancelada porque el snapshot quedó desactualizado. Actualiza antes de confirmar.',
		'orders.confirm.invalidated.auth_changed': 'Confirmación cancelada porque cambió el estado de autenticación.',
		'orders.confirm.invalidated.inputs_changed': 'Confirmación cancelada porque cambiaron los campos del formulario. Revisa y vuelve a confirmar.',
		'orders.rbac.viewerReadOnly': 'Vista de solo lectura (admin.viewer). Las mutaciones requieren admin.operator.',
		'orders.rbac.operatorRequired': 'Requiere el rol admin.operator',
		'orders.preview.title': 'Vista previa de slippage y costo',
		'orders.preview.entryLegNote': 'La vista previa estima solo la pata LIMIT de entrada (nunca envía una orden).',
		'orders.preview.empty': 'Aún no se solicitó vista previa.',
		'orders.preview.expiresAt': 'Expira en',
		'orders.preview.fingerprint': 'Huella',
		'orders.preview.effectivePrice': 'Precio efectivo',
		'orders.preview.feeEstimate': 'Comisión estimada',
		'orders.preview.slippage': 'Slippage',
		'orders.preview.constraints': 'Banderas de filtros del exchange',
		'orders.sse.live': 'Sincronización SSE activa',
		'orders.sse.disconnected': 'SSE no disponible',
		'orders.sse.lastEvent': 'Última sync: {event}',
		'orders.sse.connecting': 'SSE conectando…',
		'orders.sse.reconnecting': 'SSE reconectando…',
		'orders.sse.connected': 'SSE conectado',
		'orders.sse.snapshotCurrent': 'Snapshot actual',
		'orders.sse.snapshotStale': 'Snapshot desactualizado ({reason})',
		'orders.sse.snapshotPending': 'Cargando snapshot…',
		'orders.sse.lastGet': 'Último GET: {time}',
		'orders.sse.lastSse': 'Último SSE: {event} ({time})',
		'orders.sse.reasonDisconnected': 'SSE desconectado',
		'orders.sse.reasonConnecting': 'SSE reconectando',
		'orders.sse.reasonRefreshFailed': 'falló actualización',
		'orders.sse.reasonAwaitingResync': 'resincronización pendiente',
	};

	const locales = { en, es };
	let activeLocale = null;

	const normalizeLocale = (raw) => {
		if (!raw || typeof raw !== 'string') return null;
		const lower = raw.trim().toLowerCase();
		if (lower === 'es' || lower.startsWith('es-') || lower.startsWith('es_')) return 'es';
		if (lower === 'en' || lower.startsWith('en-') || lower.startsWith('en_')) return 'en';
		return null;
	};

	const resolveLocale = ({ search, localStorage } = {}) => {
		// 1. URL (?lang=...)
		try {
			let searchStr = '';
			if (typeof search === 'string') {
				searchStr = search;
			} else if (typeof window !== 'undefined' && window.location && window.location.search) {
				searchStr = window.location.search;
			}
			if (searchStr) {
				const params = new URLSearchParams(searchStr);
				const fromUrl = normalizeLocale(params.get('lang'));
				if (fromUrl) return fromUrl;
			}
		} catch (_) { /* ignore */ }

		// 2. localStorage
		try {
			const storage = localStorage !== undefined
				? localStorage
				: (typeof window !== 'undefined' ? window.localStorage : null);
			if (storage) {
				const val = typeof storage.getItem === 'function'
					? (storage.getItem('admin_lang') || storage.getItem('cabros-admin-lang'))
					: (storage.admin_lang || storage['cabros-admin-lang']);
				const fromStorage = normalizeLocale(val);
				if (fromStorage) return fromStorage;
			}
		} catch (_) { /* ignore */ }

		// 3. Default (strictly opt-in; en is default)
		return DEFAULT_LOCALE;
	};

	const getLocale = () => activeLocale || resolveLocale();

	const setLocale = (lang, { persist = true } = {}) => {
		const normalized = normalizeLocale(lang) || DEFAULT_LOCALE;
		activeLocale = normalized;

		if (persist) {
			try {
				if (typeof window !== 'undefined' && window.localStorage) {
					if (typeof window.localStorage.setItem === 'function') {
						window.localStorage.setItem('admin_lang', normalized);
					} else {
						window.localStorage.admin_lang = normalized;
					}
				}
			} catch (_) { /* storage write failure is non-blocking */ }
		}

		try {
			if (typeof document !== 'undefined' && document && document.documentElement) {
				document.documentElement.lang = normalized;
				document.documentElement.setAttribute('lang', normalized);
			}
		} catch (_) { /* document mutation is best-effort */ }

		return normalized;
	};

	const interpolate = (template, variables) => {
		if (typeof template !== 'string') return '';
		if (!variables || typeof variables !== 'object') return template;
		return template.replace(/\{(\w+)\}/g, (match, key) => (
			Object.prototype.hasOwnProperty.call(variables, key) ? String(variables[key]) : match
		));
	};

	const t = (key, options = {}) => {
		if (typeof key !== 'string') return '';
		const targetLang = options.lang || getLocale();
		const dict = locales[targetLang] || locales[DEFAULT_LOCALE];
		const fallbackDict = locales[DEFAULT_LOCALE];

		let text = dict[key];
		if (text === undefined) {
			text = fallbackDict[key];
		}
		if (text === undefined) {
			text = options.default !== undefined ? options.default : key;
		}

		return interpolate(text, options);
	};

	return {
		SUPPORTED_LOCALES,
		DEFAULT_LOCALE,
		locales,
		normalizeLocale,
		resolveLocale,
		getLocale,
		setLocale,
		t,
	};
}));
