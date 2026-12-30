'use strict';

const request = require('supertest');
const { PassThrough } = require('stream');
const { startTestServer, closeTestServer } = require('../helpers/supertestLoopback');

test('binds IPv4 and serves its own app while another server is listening', async () => {
	const blocker = await startTestServer((req, res) => res.end('wrong'));
	let server;
	try {
		server = await startTestServer((req, res) => res.end('intended'));
		expect(server.address().address).toBe('127.0.0.1');
		expect(server.address().port).not.toBe(blocker.address().port);
		const response = await request(server).get('/').expect(200);
		expect(response.text).toBe('intended');
		expect(server.listening).toBe(true);
	} finally {
		await closeTestServer(server);
		await closeTestServer(blocker);
	}
});

test('leaves existing servers and streaming behavior under caller control', async () => {
	const server = await startTestServer((req, res) => req.pipe(res));
	try {
		const response = await request(server).post('/').send('streamed').expect(200);
		expect(response.text).toBe('streamed');
	} finally {
		await closeTestServer(server);
	}
	expect(server.listening).toBe(false);
});

test('preserves Supertest response streams', async () => {
	const server = await startTestServer((req, res) => res.end('streamed'));
	try {
		const output = new PassThrough();
		let body = '';
		output.on('data', (chunk) => { body += chunk; });
		const finished = new Promise((resolve, reject) => {
			output.once('end', resolve);
			output.once('error', reject);
		});
		request(server).get('/').pipe(output);
		await finished;
		expect(body).toBe('streamed');
	} finally {
		await closeTestServer(server);
	}
});
