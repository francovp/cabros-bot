'use strict';

const http = require('http');

// Match the client address to prevent IPv6 wildcard port overlaps on macOS.
async function startTestServer(app) {
	const server = http.createServer(app);
	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			server.off('error', reject);
			resolve();
		});
	});
	return server;
}

async function closeTestServer(server) {
	if (server && server.listening) {
		await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	}
}

module.exports = { startTestServer, closeTestServer };
