import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test, {before, after} from 'node:test';
import {globby, globbySync, convertPathToPattern} from '../index.js';

// Tests for convertPathToPattern()
// Special glob characters like (), [], {} in literal paths must be escaped

const testDirectory = 'temp-convert-path';

before(() => {
	// Create test directories with special characters
	const directories = [
		path.join(testDirectory, 'Program Files (x86)', 'app'),
		path.join(testDirectory, 'Folder [a-z]', 'data'),
		path.join(testDirectory, 'Normal Folder', 'files'),
		path.join(testDirectory, 'github.com + Globby'), // Issue #81 - plus character
		path.join(testDirectory, 'folder {with} braces'), // Issue #81 - braces
		path.join(testDirectory, 'Next.js (app)', '[slug]'), // Issue #81 - Next.js patterns
		path.join(testDirectory, 'Next.js (app)', '[...error]'), // Issue #81 - Next.js spread patterns
	];

	for (const directory of directories) {
		fs.mkdirSync(directory, {recursive: true});
		fs.writeFileSync(path.join(directory, 'test.txt'), 'content');
		fs.writeFileSync(path.join(directory, 'test.js'), 'content');
	}
});

after(() => {
	if (fs.existsSync(testDirectory)) {
		fs.rmSync(testDirectory, {recursive: true, force: true});
	}
});

test('paths with parentheses fail without convertPathToPattern', () => {
	const directory = path.join(testDirectory, 'Program Files (x86)', 'app');
	const pattern = directory.replaceAll(path.sep, '/') + '/*.txt';

	// Without escaping, parentheses are interpreted as extglob syntax
	const result = globbySync(pattern);
	assert.deepStrictEqual(result, []);
});

test('paths with bracket ranges fail without convertPathToPattern', () => {
	const directory = path.join(testDirectory, 'Folder [a-z]', 'data');
	const pattern = directory.replaceAll(path.sep, '/') + '/*.txt';

	// Without escaping, [a-z] is interpreted as a character class
	const result = globbySync(pattern);
	assert.deepStrictEqual(result, []);
});

test('paths with parentheses work with convertPathToPattern', () => {
	const directory = path.join(testDirectory, 'Program Files (x86)', 'app');
	const pattern = convertPathToPattern(directory) + '/*.txt';

	const result = globbySync(pattern);
	assert.strictEqual(result.length, 1);
	assert.ok(result[0].includes('test.txt'));
});

test('paths with bracket ranges work with convertPathToPattern', () => {
	const directory = path.join(testDirectory, 'Folder [a-z]', 'data');
	const pattern = convertPathToPattern(directory) + '/*.txt';

	const result = globbySync(pattern);
	assert.strictEqual(result.length, 1);
	assert.ok(result[0].includes('test.txt'));
});

test('paths with only spaces work without convertPathToPattern', () => {
	const directory = path.join(testDirectory, 'Normal Folder', 'files');
	const pattern = directory.replaceAll(path.sep, '/') + '/*.txt';

	// Spaces don't need escaping in glob patterns
	const result = globbySync(pattern);
	assert.strictEqual(result.length, 1);
	assert.ok(result[0].includes('test.txt'));
});

test('async version works with convertPathToPattern', async () => {
	const directory = path.join(testDirectory, 'Program Files (x86)', 'app');
	const pattern = convertPathToPattern(directory) + '/*.txt';

	const result = await globby(pattern);
	assert.strictEqual(result.length, 1);
	assert.ok(result[0].includes('test.txt'));
});

test('combining converted path with glob pattern', () => {
	const directory = path.join(testDirectory, 'Program Files (x86)', 'app');
	const pattern = convertPathToPattern(directory) + '/*.{txt,js}';

	const result = globbySync(pattern);
	assert.strictEqual(result.length, 2);
});

test('recursive glob through directory with special characters', () => {
	// Recursive patterns work because they traverse all directories without needing to match the exact directory name
	const pattern = testDirectory + '/**/*.txt';

	const result = globbySync(pattern);
	assert.ok(result.length >= 3); // At least 3 test.txt files

	// Verify all expected files are found
	const expectedPaths = [
		'Program Files (x86)/app/test.txt',
		'Folder [a-z]/data/test.txt',
		'Normal Folder/files/test.txt',
	];

	for (const expectedPath of expectedPaths) {
		assert.ok(result.some(file => file.includes(expectedPath)));
	}
});

// Tests for issue #81 - special characters in directory names

test('paths with plus character work without convertPathToPattern', () => {
	const directory = path.join(testDirectory, 'github.com + Globby');
	const pattern = directory.replaceAll(path.sep, '/') + '/*.txt';

	// Plus character followed by space is treated as literal
	const result = globbySync(pattern);
	assert.strictEqual(result.length, 1);
	assert.ok(result[0].includes('test.txt'));
});

test('paths with plus character work with convertPathToPattern', () => {
	const directory = path.join(testDirectory, 'github.com + Globby');
	const pattern = convertPathToPattern(directory) + '/*.txt';

	const result = globbySync(pattern);
	assert.strictEqual(result.length, 1);
	assert.ok(result[0].includes('test.txt'));
});

test('paths with braces work without convertPathToPattern', () => {
	const directory = path.join(testDirectory, 'folder {with} braces');
	const pattern = directory.replaceAll(path.sep, '/') + '/*.txt';

	// Braces are only special when they contain comma-separated alternatives like {a,b} Single words in braces like {with} are treated as literal
	const result = globbySync(pattern);
	assert.strictEqual(result.length, 1);
	assert.ok(result[0].includes('test.txt'));
});

test('paths with braces work with convertPathToPattern', () => {
	const directory = path.join(testDirectory, 'folder {with} braces');
	const pattern = convertPathToPattern(directory) + '/*.txt';

	const result = globbySync(pattern);
	assert.strictEqual(result.length, 1);
	assert.ok(result[0].includes('test.txt'));
});

test('Next.js [slug] pattern fails without convertPathToPattern', () => {
	const directory = path.join(testDirectory, 'Next.js (app)', '[slug]');
	const pattern = directory.replaceAll(path.sep, '/') + '/*.txt';

	// Without escaping, [] and () are glob syntax
	const result = globbySync(pattern);
	assert.deepStrictEqual(result, []);
});

test('Next.js [slug] pattern works with convertPathToPattern', () => {
	const directory = path.join(testDirectory, 'Next.js (app)', '[slug]');
	const pattern = convertPathToPattern(directory) + '/*.txt';

	const result = globbySync(pattern);
	assert.strictEqual(result.length, 1);
	assert.ok(result[0].includes('test.txt'));
});

test('Next.js [...error] pattern fails without convertPathToPattern', () => {
	const directory = path.join(testDirectory, 'Next.js (app)', '[...error]');
	const pattern = directory.replaceAll(path.sep, '/') + '/*.txt';

	// Without escaping, [] and () are glob syntax
	const result = globbySync(pattern);
	assert.deepStrictEqual(result, []);
});

test('Next.js [...error] pattern works with convertPathToPattern', () => {
	const directory = path.join(testDirectory, 'Next.js (app)', '[...error]');
	const pattern = convertPathToPattern(directory) + '/*.txt';

	const result = globbySync(pattern);
	assert.strictEqual(result.length, 1);
	assert.ok(result[0].includes('test.txt'));
});

test('convertPathToPattern with async globby', async () => {
	const directory = path.join(testDirectory, 'Next.js (app)', '[slug]');
	const pattern = convertPathToPattern(directory) + '/**/*';

	const result = await globby(pattern);
	assert.strictEqual(result.length, 2); // Test.txt and test.js
});
