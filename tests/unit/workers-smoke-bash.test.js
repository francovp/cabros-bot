const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

test('Workers smoke probes run with an empty header array on macOS Bash', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workers-smoke-'));
	try {
		fs.writeFileSync(path.join(dir, 'curl'), `#!/bin/sh
case "$*" in
  *" -D - "*) printf "x-cabros-deployment-target: cloudflare-workers\\r\\n" ;;
  *"/api/jobs"*) printf 503 ;;
  *"/api/symbols/resolve"*) printf '{"totalEntries":18}' ;;
  *"bogus"*) printf 400 ;;
  *"smoke-invalid-key"*) printf 403 ;;
  *"/api/webhook/alert"*) printf 401 ;;
  *) printf 200 ;;
esac
`, { mode: 0o755 });
		const result = spawnSync('/bin/bash', ['workers/api/smoke.sh'], {
			cwd: path.resolve(__dirname, '../..'), encoding: 'utf8',
			env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, WORKERS_BASE_URL: 'https://example.test', WEBHOOK_API_KEY: 'synthetic' },
		});
		expect(result.stderr).toBe('');
		expect(result.status).toBe(0);
		expect(result.stdout).toContain('SMOKE_OK');
	} finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
