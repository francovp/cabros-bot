'use strict';

/* global window */

// Independent projections for the control center. The shell owns mounting and
// transport; this module never makes requests or changes trading state.
(function exposeControlCenter(root, factory) {
	const api = factory();
	if (typeof module === 'object' && module.exports) module.exports = api;
	else root.CabrosAdminControlCenter = api;
}(typeof window === 'undefined' ? globalThis : window, () => {
	const pauseState = (value) => {
		const snapshot = value && typeof value === 'object' ? value : {};
		const reason = typeof snapshot.unavailableReason === 'string' ? snapshot.unavailableReason : null;
		if (snapshot.unavailable === true || snapshot.effectiveState === 'unavailable'
			|| (snapshot.blocked === true && snapshot.effectiveState !== 'paused')) return { state: 'unavailable', reason };
		if (snapshot.effectiveState === 'paused') return { state: 'paused', reason: null };
		if ((snapshot.effectiveState === 'open' || snapshot.effectiveState === 'inactive') && snapshot.blocked === false) {
			return { state: snapshot.effectiveState, reason: null };
		}
		return { state: 'unavailable', reason };
	};

	const riskMeter = (used, limit) => {
		if (typeof used !== 'number' || typeof limit !== 'number' || !Number.isFinite(used)
			|| !Number.isFinite(limit) || used < 0 || limit <= 0) return { percent: null, tone: 'unknown' };
		const ratio = used / limit;
		return { percent: Math.min(100, ratio * 100), tone: ratio >= 1 ? 'tripped' : ratio >= 0.8 ? 'warning' : 'normal' };
	};

	const balances = (payload) => (Array.isArray(payload?.balances) ? payload.balances : [])
		.filter((row) => row && typeof row.asset === 'string' && /^[A-Z0-9]+$/.test(row.asset)
			&& typeof row.free === 'string' && /^\d+(?:\.\d+)?$/.test(row.free)
			&& typeof row.locked === 'string' && /^\d+(?:\.\d+)?$/.test(row.locked))
		.map(({ asset, free, locked }) => ({ asset, free, locked }));

	const reasons = new Set(('ELIGIBLE MISSING_SIGNAL_ID INVALID_SIGNAL_ID SIGNAL_ID_MISMATCH SIGNAL_NOT_VERIFIED UNTRUSTED_PROVENANCE REPLAY_NOT_ALLOWED TEST_NOT_ALLOWED SHADOW_NOT_ALLOWED NO_EXECUTION_OPT_IN INPUTS_CHANGED POLICY_NOT_CONFIGURED POLICY_VERSION_UNSUPPORTED SOURCE_NOT_ALLOWED STRATEGY_NOT_ALLOWED SYMBOL_NOT_ALLOWED SIDE_NOT_ALLOWED NOTIONAL_EXCEEDS_CAP STALE_EVIDENCE QUOTE_DRIFT_EXCEEDED SELL_INVENTORY_REQUIRED SELL_EXCEEDS_INVENTORY SHORTS_NOT_ALLOWED SENTIMENT_REJECTED PAUSED SUPERSEDED OUTCOME_SUPPRESSED ENVIRONMENT_MISMATCH PORTFOLIO_LIMIT_EXCEEDED PROTECTION_REQUIRED FILTER_REJECTED MISSING_REQUIRED_EVIDENCE INTERNAL_ERROR').split(' '));
	const gateDecision = (payload) => {
		const status = payload?.status || {};
		const decision = status.decision || {};
		const verdict = status.verdict || decision.verdict;
		const reason = status.reason || decision.reason;
		return {
			verdict: ['would-submit', 'blocked', 'unknown'].includes(verdict) ? verdict : 'unknown',
			reason: reasons.has(reason) ? reason : 'UNKNOWN',
			policyVersion: typeof status.policyVersion === 'string' ? status.policyVersion : null,
			sizingBasis: decision.sizingBasis || null,
			deferredChecks: Array.isArray(decision.deferredChecks) ? decision.deferredChecks.filter((item) => typeof item === 'string') : [],
		};
	};

	const outcomeStatus = (data) => {
		if (data?.status === 'failed') return 'failed';
		if (data?.status === 'submitted' && data.orderStatus === 'FILLED') return 'filled';
		if (data?.status === 'submitted' && ['NEW', 'PARTIALLY_FILLED'].includes(data.orderStatus)) return 'resting';
		return 'unknown';
	};

	const mutatePause = async ({ role, action, reason, confirm, request }) => {
		if (role !== 'admin.operator' || !['pause', 'resume'].includes(action)
			|| typeof confirm !== 'function' || typeof request !== 'function') return false;
		if (await confirm(action, reason) !== true) return false;
		await request(`/api/trading/binance/${action}`, { reason: typeof reason === 'string' ? reason : '' });
		return true;
	};

	const subscribeEvents = (subscribe, refresh, outcome) => {
		let active = true;
		const onRefresh = () => { if (active) refresh(); };
		const onOutcome = (event) => { if (active) outcome(event); };
		const removers = [subscribe('trading-control-changed', onRefresh),
			subscribe('trading-auto-paused', onRefresh), subscribe('auto-trade-outcome', onOutcome)];
		return () => {
			active = false;
			removers.forEach((remove) => { if (typeof remove === 'function') remove(); });
		};
	};

	// A self-contained view: the shell supplies its authenticated transport and SSE
	// subscription. Optional routes are read only when present in the contract.
	const createView = ({ document, contract, request, role, confirm, onSseEvent, onDetach, locale, getBackendParam }) => {
		const strings = {
			en: { title: 'Automated Trading Control Center', kill: 'Spot kill switch', unavailable: 'Unavailable — trading blocked', open: 'Open', paused: 'Paused', inactive: 'Inactive', reason: 'Reason', pausedBy: 'Paused by', pausedAt: 'Paused at', pausedReason: 'Pause reason', free: 'Free', locked: 'Locked', pause: 'Pause', resume: 'Resume', risk: 'Portfolio risk guardrails', positions: 'Open positions', exposure: 'Total exposure (quote)', loss: 'Daily realized loss (UTC)', consecutive: 'Consecutive losses', triggered: 'Last triggered guard', autoPaused: 'Auto-paused at', gate: 'Auto-trade policy gate', autoEnabled: 'Auto-trade enabled (ENABLE_AUTO_TRADE)', policyGateConfig: 'Policy gate configuration', enabled: 'Enabled', dryRun: 'Dry run', decisions: 'Recent decisions', refreshDecisions: 'Refresh decisions', inspector: 'Signal ID inspector', inspect: 'Inspect', balances: 'Spot account balances', refresh: 'Refresh', sandbox: 'Futures sandbox (read-only)', stream: 'Live outcomes', noData: 'Unavailable or no data', forbidden: 'Access denied (403)', upstream: 'Exchange unavailable (502)', invalid: 'Invalid signal ID', confirm: 'Confirm change to Spot trading control?', noDecisions: 'No decisions available', enabledYes: 'Yes', enabledNo: 'No', unknown: 'Unknown', deferred: 'Deferred checks', sizing: 'Sizing basis', policy: 'Policy version', reconciliation: 'Inspect unknown outcome', reconciliationQueue: 'Open reconciliation queue', reconcileLoad: 'Load reconciliation', reservation: 'Reservation ID', verdict: 'Verdict', state: 'State', symbol: 'Symbol', side: 'Side', updated: 'Updated', ready: 'Ready', statusLabel: 'Status', avgPrice: 'Average price', quoteSpent: 'Quote spent', invalidReservation: 'Invalid reservation ID', signalId: 'Signal ID', maxNotional: 'Maximum notional', plannedNotional: 'Planned notional', basis: 'Basis', createdAt: 'Created at', updatedAt: 'Updated at', filled: 'Filled', resting: 'Resting', failed: 'Failed', wouldSubmit: 'Would submit', blocked: 'Blocked' },
			es: { title: 'Centro de control de trading automático', kill: 'Interruptor de Spot', unavailable: 'No disponible — trading bloqueado', open: 'Abierto', paused: 'Pausado', inactive: 'Inactivo', reason: 'Motivo', pausedBy: 'Pausado por', pausedAt: 'Pausado el', pausedReason: 'Motivo de pausa', free: 'Disponible', locked: 'Bloqueado', pause: 'Pausar', resume: 'Reanudar', risk: 'Límites de riesgo de cartera', positions: 'Posiciones abiertas', exposure: 'Exposición total (cotización)', loss: 'Pérdida realizada diaria (UTC)', consecutive: 'Pérdidas consecutivas', triggered: 'Último límite activado', autoPaused: 'Pausa automática', gate: 'Política de trading automático', autoEnabled: 'Trading automático habilitado (ENABLE_AUTO_TRADE)', policyGateConfig: 'Configuración de la política', enabled: 'Habilitado', dryRun: 'Simulación', decisions: 'Decisiones recientes', refreshDecisions: 'Actualizar decisiones', inspector: 'Consultar ID de señal', inspect: 'Consultar', balances: 'Saldos de cuenta Spot', refresh: 'Actualizar', sandbox: 'Sandbox de futuros (solo lectura)', stream: 'Resultados en vivo', noData: 'No disponible o sin datos', forbidden: 'Acceso denegado (403)', upstream: 'Exchange no disponible (502)', invalid: 'ID de señal inválido', confirm: '¿Confirmar cambio del control de trading Spot?', noDecisions: 'No hay decisiones disponibles', enabledYes: 'Sí', enabledNo: 'No', unknown: 'Desconocido', deferred: 'Comprobaciones pendientes', sizing: 'Base de tamaño', policy: 'Versión de política', reconciliation: 'Consultar resultado desconocido', reconciliationQueue: 'Abrir cola de reconciliación', reconcileLoad: 'Cargar reconciliación', reservation: 'ID de reserva', verdict: 'Veredicto', state: 'Estado', symbol: 'Símbolo', side: 'Lado', updated: 'Actualizado', ready: 'Listo', statusLabel: 'Estado', avgPrice: 'Precio promedio', quoteSpent: 'Cotización gastada', invalidReservation: 'ID de reserva inválido', signalId: 'ID de señal', maxNotional: 'Importe nocional máximo', plannedNotional: 'Importe nocional previsto', basis: 'Base', createdAt: 'Creado el', updatedAt: 'Actualizado el', filled: 'Ejecutada', resting: 'Pendiente', failed: 'Fallida', wouldSubmit: 'Se enviaría', blocked: 'Bloqueada' },
		};
		const t = strings[locale === 'es' ? 'es' : 'en'];
		let active = true;
		const el = (tag, text, cls) => {
			const node = document.createElement(tag);
			if (text !== undefined) node.textContent = String(text);
			if (cls) node.className = cls;
			return node;
		};
		const show = (value) => value === undefined || value === null || value === '' ? '—' : String(value);
		const validId = (value) => /^[A-Za-z0-9._:-]{1,128}$/.test(value) && value !== '.' && value !== '..';
		const section = (title) => {
			const node = el('section', undefined, 'operation-card');
			node.append(el('h3', title));
			return node;
		};
		const row = (host, label, value) => host.append(el('p', `${label}: ${show(value)}`));
		const root = el('section', undefined, 'dashboard control-center');
		root.append(el('h2', t.title));
		const kill = section(t.kill);
		const killBody = el('div');
		killBody.setAttribute('role', 'status');
		killBody.setAttribute('aria-live', 'polite');
		kill.append(killBody);
		root.append(kill);
		const risk = section(t.risk);
		const riskBody = el('div');
		risk.append(riskBody);
		root.append(risk);
		const gate = section(t.gate);
		const gateBody = el('div');
		const decisionsBody = el('div');
		gate.append(gateBody, decisionsBody);
		root.append(gate);
		const balancePanel = section(t.balances);
		const balanceBody = el('div');
		balancePanel.append(balanceBody);
		root.append(balancePanel);
		const sandbox = section(t.sandbox);
		const sandboxBody = el('div');
		sandbox.append(sandboxBody);
		root.append(sandbox);
		const stream = section(t.stream);
		const streamBody = el('div');
		streamBody.setAttribute('role', 'log');
		streamBody.setAttribute('aria-live', 'polite');
		stream.append(streamBody);
		root.append(stream);

		const has = (path) => Boolean(contract?.paths?.[path]?.get);
		const load = async (path, method = 'GET', body) => {
			let status;
			const transportButton = el('button');
			const transportOutput = el('div');
			try {
				const data = await request({ definition: { method, path, requiredRole: method === 'GET' ? 'admin.viewer' : 'admin.operator' }, path, body,
					button: transportButton, output: transportOutput, isCurrent: () => active, captureResponseStatus: (value) => { status = value; } });
				return { data, status };
			} catch (error) { return { status: error.status || error.statusCode }; }
		};
		const failure = (status) => status === 403 ? t.forbidden : status === 502 ? t.upstream : t.noData;
		let pauseGeneration = 0;
		let mutationBusy = false;
		let statusGeneration = 0;
		let balanceGeneration = 0;
		let decisionsGeneration = 0;
		const loadPause = async () => {
			const current = ++pauseGeneration;
			killBody.replaceChildren(el('p', t.unavailable, 'status-badge status-danger'));
			const result = await load('/api/trading/binance/pause');
			if (!active || current !== pauseGeneration) return;
			killBody.replaceChildren();
			const state = result.data?.state || {};
			const projected = pauseState(state);
			killBody.append(el('p', t[projected.state] || t.unavailable, `status-badge status-${projected.state === 'open' ? 'ready' : 'danger'}`));
			if (projected.reason) row(killBody, t.reason, projected.reason);
			if (!result.data) row(killBody, t.kill, failure(result.status));
			row(killBody, t.pausedBy, state.pausedBy);
			row(killBody, t.pausedAt, state.pausedAt);
			row(killBody, t.pausedReason, state.pausedReason);
			if (role === 'admin.operator') {
				const input = el('input');
				input.placeholder = t.reason;
				input.maxLength = 280;
				input.setAttribute('aria-label', t.reason);
				killBody.append(input);
				['pause', 'resume'].forEach((action) => {
					const button = el('button', t[action]); button.type = 'button';
					button.disabled = mutationBusy;
					button.addEventListener('click', async () => {
						if (!active || mutationBusy || typeof confirm !== 'function' || confirm(`${t.confirm} ${t[action]}`) !== true) return;
						mutationBusy = true;
						button.disabled = true;
						const mutationResult = await load(`/api/trading/binance/${action}`, 'POST', { reason: input.value });
						mutationBusy = false;
						if (active) {
							await loadPause();
							if (!mutationResult.data) row(killBody, t[action], failure(mutationResult.status));
						}
					});
					killBody.append(button);
				});
			}
		};
		const loadStatus = async () => {
			const current = ++statusGeneration;
			const { data } = await load('/api/status');
			if (!active || current !== statusGeneration) return;
			riskBody.replaceChildren(); gateBody.replaceChildren();
			const auto = data?.trading?.autoTrade || {}; const guards = auto.riskGuards || {};
			const limits = guards.limits || {}; const used = guards.utilization || {};
			[['positions', 'openPositions', 'maxOpenPositions'], ['exposure', 'totalExposureQuote', 'maxTotalExposure'], ['loss', 'dailyRealizedLossQuote', 'maxDailyLoss'], ['consecutive', 'consecutiveLosses', 'maxConsecutiveLosses']].forEach(([label, value, limit]) => {
				const meter = riskMeter(used[value], limits[limit]);
				const percent = meter.percent === null ? '—' : `${Math.round(meter.percent)}%`;
				const line = el('p', `${t[label]}: ${show(used[value])} / ${show(limits[limit])} (${percent})`, `status-${meter.tone === 'tripped' ? 'danger' : meter.tone === 'warning' ? 'active' : 'disabled'}`);
				if (meter.percent !== null) {
					const progress = el('progress');
					progress.max = 100;
					progress.value = meter.percent;
					progress.setAttribute('aria-label', t[label]);
					line.append(progress);
				}
				riskBody.append(line);
			});
			row(riskBody, t.triggered, guards.lastTriggeredGuard); row(riskBody, t.autoPaused, guards.autoPausedAt);
			row(gateBody, t.autoEnabled, typeof auto.enabled === 'boolean' ? t[auto.enabled ? 'enabledYes' : 'enabledNo'] : t.unknown);
			row(gateBody, t.policyGateConfig, t.unknown);
			row(gateBody, t.dryRun, typeof auto.dryRun === 'boolean' ? t[auto.dryRun ? 'enabledYes' : 'enabledNo'] : t.unknown);
		};
		const riskRefresh = el('button', t.refresh);
		riskRefresh.type = 'button';
		riskRefresh.addEventListener('click', loadStatus);
		risk.append(riskRefresh);
		const refreshBalances = async () => {
			const current = ++balanceGeneration;
			const result = await load('/api/trading/binance/account/balances');
			if (!active || current !== balanceGeneration) return;
			balanceBody.replaceChildren();
			if (!result.data) {
				balanceBody.append(el('p', failure(result.status)));
			} else {
				const items = balances(result.data);
				if (!items.length) balanceBody.append(el('p', t.noData));
				items.forEach((item) => row(balanceBody, item.asset, `${t.free}: ${item.free} · ${t.locked}: ${item.locked}`));
			}
		};
		const refresh = el('button', t.refresh);
		refresh.type = 'button';
		refresh.addEventListener('click', refreshBalances);
		balancePanel.append(refresh);
		const loadDecisions = async () => {
			if (!has('/api/trading/auto-trade/decisions')) {
				decisionsBody.replaceChildren(el('p', t.noData));
				return;
			}
			const current = ++decisionsGeneration;
			const { data } = await load('/api/trading/auto-trade/decisions');
			if (!active || current !== decisionsGeneration) return;
			const host = el('div'); host.append(el('h4', t.decisions));
			const decisions = Array.isArray(data?.decisions) ? data.decisions : [];
			if (!data) {
				host.append(el('p', t.noData));
			} else if (!decisions.length) {
				host.append(el('p', t.noDecisions));
			} else {
				const table = el('table');
				const head = el('thead');
				const heading = el('tr');
				[t.signalId, t.symbol, t.side, t.verdict, t.reason, t.state, t.updated].forEach((label) => {
					const cell = el('th', label);
					cell.setAttribute('scope', 'col');
					heading.append(cell);
				});
				head.append(heading);
				const body = el('tbody');
				decisions.slice(0, 50).forEach((item) => {
					const safe = gateDecision({ status: item });
					const line = el('tr');
					[item.signalId, item.symbol, item.side, safe.verdict, safe.reason, item.state, item.updatedAt].forEach((value) => line.append(el('td', show(value))));
					body.append(line);
				});
				table.append(head, body);
				host.append(table);
			}
			decisionsBody.replaceChildren(host);
		};
		const decisionsRefresh = el('button', t.refreshDecisions);
		decisionsRefresh.type = 'button';
		decisionsRefresh.addEventListener('click', loadDecisions);
		if (has('/api/trading/auto-trade/decisions')) gate.append(decisionsRefresh);
		const loadOptional = async () => {
			loadDecisions();
			if (has('/api/trading/futures-sandbox/status')) {
				const { data, status } = await load('/api/trading/futures-sandbox/status'); if (!active) return;
				sandboxBody.replaceChildren();
				if (!data) {
					sandboxBody.append(el('p', failure(status)));
				} else {
					row(sandboxBody, t.enabled, data.enabled);
					row(sandboxBody, t.statusLabel, data.status);
					row(sandboxBody, t.ready, data.ready);
				}
			} else {
				sandboxBody.append(el('p', t.noData));
			}
		};
		const inspector = section(t.inspector);
		const signal = el('input');
		signal.setAttribute('aria-label', t.inspector);
		const inspect = el('button', t.inspect);
		inspect.type = 'button';
		const inspection = el('div');
		let inspectionGeneration = 0;
		inspect.addEventListener('click', async () => {
			const current = ++inspectionGeneration;
			const id = signal.value.trim(); inspection.replaceChildren();
			if (!validId(id)) {
				inspection.append(el('p', t.invalid));
				return;
			}
			const { data, status } = await load(`/api/trading/auto-trade/status/${encodeURIComponent(id)}`);
			if (!active || current !== inspectionGeneration) return;
			if (!data) {
				inspection.append(el('p', failure(status)));
				return;
			}
			const result = gateDecision(data);
			row(inspection, t.verdict, result.verdict);
			row(inspection, t.reason, result.reason);
			row(inspection, t.policy, result.policyVersion);
			row(inspection, t.deferred, result.deferredChecks.join(', '));
			['symbol', 'side', 'maxNotional', 'plannedNotional', 'basis'].forEach((key) => row(inspection, `${t.sizing} · ${t[key]}`, result.sizingBasis?.[key]));
		});
		inspector.append(signal, inspect, inspection);
		root.append(inspector);
		const reconcile = section(t.reconciliation);
		reconcile.id = 'control-reconciliation';
		const reservationInput = el('input');
		reservationInput.setAttribute('aria-label', t.reservation);
		const reconcileButton = el('button', t.reconcileLoad);
		reconcileButton.type = 'button';
		const reconcileOutput = el('div');
		reconcileOutput.setAttribute('role', 'status');
		reconcileButton.addEventListener('click', async () => {
			const id = reservationInput.value.trim();
			reconcileOutput.replaceChildren();
			if (!validId(id)) {
				reconcileOutput.append(el('p', t.invalidReservation));
				return;
			}
			const result = await load(`/api/trading/binance/reconciliation/${encodeURIComponent(id)}`);
			if (!active) return;
			if (!result.data?.reservation) {
				reconcileOutput.append(el('p', failure(result.status)));
			} else {
				['id', 'status', 'symbol', 'side', 'createdAt', 'updatedAt'].forEach((key) => {
					const label = key === 'id' ? t.reservation : key === 'status' ? t.statusLabel : t[key];
					const value = ['symbol', 'side'].includes(key) ? (result.data.reservation.signalContext?.[key] ?? result.data.reservation[key]) : result.data.reservation[key];
					row(reconcileOutput, label, value);
				});
			}
		});
		reconcile.append(reservationInput, reconcileButton, reconcileOutput);
		root.append(reconcile);
		const unsubscribe = onSseEvent((type, data) => {
			if (!active) return;
			if (type === 'trading-control-changed' || type === 'trading-auto-paused') {
				loadPause();
				loadStatus();
				loadDecisions();
			}
			if (type === 'auto-trade-outcome') {
				loadDecisions();
				loadStatus();
				const entry = el('div');
				const status = outcomeStatus(data);
				entry.append(el('span', t[status], `status-badge status-${status === 'filled' ? 'ready' : status === 'resting' ? 'active' : 'danger'}`));
				row(entry, `${t.symbol} / ${t.side}`, `${show(data?.symbol)} · ${show(data?.side)}`);
				row(entry, `${t.avgPrice} / ${t.quoteSpent}`, `${show(data?.avgPrice)} · ${show(data?.quoteSpent)}`);
				if (status === 'unknown' && validId(data?.reservationId || '')) {
					const link = el('a', t.reconciliation);
					link.href = '#control-reconciliation';
					link.addEventListener('click', (event) => {
						event.preventDefault();
						reservationInput.value = data.reservationId;
						if (typeof reconcile.scrollIntoView === 'function') reconcile.scrollIntoView();
						if (typeof reservationInput.focus === 'function') reservationInput.focus();
					});
					entry.append(link);
				} else if (status === 'unknown') {entry.append(el('p', t.reconciliation));}
				if (status === 'unknown') {
					const queueLink = el('a', t.reconciliationQueue);
					const backend = typeof getBackendParam === 'function' ? getBackendParam() : '';
					queueLink.href = `?view=orders&tab=reconciliation${validId(data?.reservationId || '') ? `&reservationId=${encodeURIComponent(data.reservationId)}` : ''}${backend ? `&backend=${encodeURIComponent(backend)}` : ''}`;
					entry.append(queueLink);
				}
				streamBody.append(entry);
				if (streamBody.children.length > 50) streamBody.removeChild(streamBody.children[0]);
			}
		});
		onDetach(() => {
			active = false;
			pauseGeneration += 1;
			unsubscribe();
		});
		loadPause();
		loadStatus();
		refreshBalances();
		loadOptional();
		return root;
	};

	return { pauseState, riskMeter, balances, gateDecision, outcomeStatus, mutatePause, subscribeEvents, createView };
}));
