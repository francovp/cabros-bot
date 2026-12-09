'use strict';

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT_DIR, 'src');
const DIST_DIR = path.join(ROOT_DIR, 'dist');

const SOURCE_FILES = ['enums.js', 'errors.js', 'client.js', 'index.js'];

function build() {
	fs.mkdirSync(DIST_DIR, { recursive: true });
	for (const file of SOURCE_FILES) {
		const srcPath = path.join(SRC_DIR, file);
		const distPath = path.join(DIST_DIR, file);
		fs.copyFileSync(srcPath, distPath);
	}
	return SOURCE_FILES.map((file) => path.join(DIST_DIR, file));
}

if (require.main === module) {
	const outputs = build();
	console.log(`Built cabros-bot-sdk (${outputs.length} files) -> ${DIST_DIR}`);
}

module.exports = { build };
