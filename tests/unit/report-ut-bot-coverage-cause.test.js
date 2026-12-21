const { parseInputPayload } = require('../../scripts/report-ut-bot-coverage');

it('preserves the original JSON parsing error for invalid JSONL', () => {
	try {
		parseInputPayload('{"valid":true}\nnot-json');
		throw new Error('expected parsing to fail');
	} catch (error) {
		expect(error.message).toMatch(/Invalid JSON on line 2/);
		expect(error.cause).toBeInstanceOf(SyntaxError);
	}
});
