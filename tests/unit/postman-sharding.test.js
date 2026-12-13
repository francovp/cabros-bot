const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadPostmanCollection, writePostmanCollection } = require('../../scripts/postman-collection');

describe('sharded Postman collection loader', () => {
	const postmanDir = path.join(__dirname, '../../postman');

	it('loads collection metadata and all domain shards deterministically', () => {
		const collection = loadPostmanCollection(postmanDir);
		expect(collection.info).toBeDefined();
		expect(collection.info.name).toBe('CabrosBot');
		expect(Array.isArray(collection.variable)).toBe(true);
		expect(Array.isArray(collection.item)).toBe(true);
		expect(collection.item.length).toBeGreaterThanOrEqual(117);
	});

	it('materializes CabrosBot.postman_collection.json to a temp path without mutating the repo', () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cabros-postman-'));
		try {
			const outPath = path.join(tmpDir, 'CabrosBot.postman_collection.json');
			const written = writePostmanCollection(outPath, postmanDir);
			expect(written).toBe(outPath);
			const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
			expect(parsed).toEqual(loadPostmanCollection(postmanDir));
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
