const fs = require('fs');
const path = require('path');

const DEFAULT_POSTMAN_DIR = path.join(__dirname, '../postman');
const DEFAULT_OUTPUT_PATH = path.join(__dirname, '../CabrosBot.postman_collection.json');

/**
 * Loads the sharded Postman collection from `postman/collection.json` and
 * all domain shard files `postman/*.json` in deterministic sorted order.
 *
 * @param {string} [postmanDir]
 * @returns {{ info: object, variable: Array<object>, item: Array<object> }}
 */
function loadPostmanCollection(postmanDir = DEFAULT_POSTMAN_DIR) {
	const metaPath = path.join(postmanDir, 'collection.json');
	const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));

	const shardFiles = fs
		.readdirSync(postmanDir)
		.filter((file) => file.endsWith('.json') && file !== 'collection.json')
		.sort();

	const items = [];
	for (const file of shardFiles) {
		const shardPath = path.join(postmanDir, file);
		const shardItems = JSON.parse(fs.readFileSync(shardPath, 'utf8'));
		if (!Array.isArray(shardItems)) {
			throw new Error(`Postman shard ${file} must export a JSON array of items`);
		}
		items.push(...shardItems);
	}

	return {
		...meta,
		item: items,
	};
}

/**
 * Writes the assembled Postman collection to disk for local Postman import.
 *
 * @param {string} [outputPath]
 * @param {string} [postmanDir]
 * @returns {string}
 */
function writePostmanCollection(outputPath = DEFAULT_OUTPUT_PATH, postmanDir = DEFAULT_POSTMAN_DIR) {
	const collection = loadPostmanCollection(postmanDir);
	fs.writeFileSync(outputPath, `${JSON.stringify(collection, null, '\t')}\n`, 'utf8');
	return outputPath;
}

if (require.main === module) {
	const writtenPath = writePostmanCollection();
	console.log(`Built Postman collection at ${writtenPath}`);
}

module.exports = {
	loadPostmanCollection,
	writePostmanCollection,
};
