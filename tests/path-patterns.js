import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import {test} from 'node:test';
import {temporaryDirectory} from 'tempy';
import {convertPathToPattern, isDynamicPattern} from '../index.js';
import {globPaths} from '../paths.js';

const createDirectory = testContext => {
	const cwd = temporaryDirectory();
	testContext.after(async () => fs.rm(cwd, {recursive: true, force: true}));
	return cwd;
};

test('detects an expandable brace pair after a literal brace pair', () => {
	assert.equal(isDynamicPattern('report{draft}.{pdf,docx}'), true);
	assert.equal(isDynamicPattern('report{draft}.pdf'), false);
});

test('only matches the named paths when a literal bang starts a brace alternative', async t => {
	const cwd = createDirectory(t);
	await Promise.all(['!keep.txt', 'other.txt', 'unrelated.txt'].map(file => fs.writeFile(path.join(cwd, file), '')));
	assert.deepEqual(new Set(await globPaths('{!keep,other}*.txt', {cwd})), new Set(['!keep.txt', 'other.txt']));
	assert.deepEqual(await globPaths('./!keep*.txt', {cwd}), ['!keep.txt']);
});

test('matches absolute and explicitly named symlink bases alongside a cwd wildcard', async t => {
	const cwd = createDirectory(t);
	const directory = path.join(cwd, 'nested');
	await fs.mkdir(directory);
	await fs.symlink(directory, path.join(cwd, 'link'), 'dir');
	await Promise.all([fs.writeFile(path.join(directory, 'keep.log'), ''), fs.writeFile(path.join(cwd, 'other.txt'), '')]);
	const absolutePattern = `${convertPathToPattern(directory)}/*.log`;
	const absoluteMatch = path.normalize(path.join(directory, 'keep.log'));
	const results = await globPaths([absolutePattern, 'link/*.log', '*.txt'], {cwd, followSymbolicLinks: false});
	assert.deepEqual(new Set(results.map(file => path.normalize(file))), new Set([absoluteMatch, path.join('link', 'keep.log'), 'other.txt']));
});

test('scans same-base brace alternatives in one walk', async t => {
	const cwd = createDirectory(t);
	await Promise.all(['one.js', 'two.ts'].map(file => fs.writeFile(path.join(cwd, file), '')));
	let reads = 0;
	const readdir = async (directory, options, callback) => {
		reads++;
		let entries;
		try {
			entries = await fs.readdir(directory, options);
		} catch (error) {
			callback(error);
			return;
		}

		callback(null, entries);
	};

	assert.deepEqual(new Set(await globPaths('**/*.{js,ts}', {cwd, fs: {readdir}})), new Set(['one.js', 'two.ts']));
	assert.equal(reads, 1);
});

test('a non-directory glob base does not abort other matches', async t => {
	const cwd = createDirectory(t);
	await Promise.all(['config', 'other.txt'].map(file => fs.writeFile(path.join(cwd, file), '')));
	assert.deepEqual(await globPaths(['config/*.json', '*.txt'], {cwd}), ['other.txt']);
});

test('resolves a parent segment after following the literal symlink base', async t => {
	if (process.platform === 'win32') {
		t.skip('uses POSIX symlink and parent resolution');
		return;
	}

	const cwd = createDirectory(t);
	const directory = path.join(cwd, 'parent', 'child');
	await fs.mkdir(directory, {recursive: true});
	await fs.symlink(directory, path.join(cwd, 'link'), 'dir');
	await fs.writeFile(path.join(cwd, 'parent', 'keep.txt'), '');
	await fs.writeFile(path.join(cwd, 'keep.txt'), '');
	t.assert.deepStrictEqual(await globPaths(['link/../*.txt', 'keep.txt'], {cwd, followSymbolicLinks: false}), ['keep.txt', 'link/../keep.txt']);
});

test('keeps a relative search relative after repeated separators', async t => {
	const cwd = createDirectory(t);
	await fs.writeFile(path.join(cwd, 'keep.txt'), '');
	assert.deepEqual(await globPaths('.//*', {cwd}), ['keep.txt']);
});

test('reports access errors during a search', async t => {
	const cwd = createDirectory(t);
	const readdir = (_directory, _options, callback) => {
		const error = Object.assign(new Error('Access denied'), {code: 'EACCES'});
		callback(error);
	};

	await assert.rejects(globPaths('*.txt', {cwd, fs: {readdir}}), {code: 'EACCES'});
	assert.deepEqual(await globPaths('*.txt', {cwd, fs: {readdir}, suppressErrors: true}), []);
});

test('a literal directory suffix requires a directory', async t => {
	const cwd = createDirectory(t);
	await fs.mkdir(path.join(cwd, 'directory'));
	await fs.writeFile(path.join(cwd, 'file'), '');
	assert.deepEqual(await globPaths('{directory,file}/', {cwd}), ['directory/']);
});

test('a trailing globstar cannot match a regular file as its base', async t => {
	const cwd = createDirectory(t);
	await fs.mkdir(path.join(cwd, 'plain'));
	await fs.mkdir(path.join(cwd, 'nested/config'), {recursive: true});
	await fs.writeFile(path.join(cwd, 'plain/config'), '');
	await fs.writeFile(path.join(cwd, 'nested/config/file.js'), '');
	const directoriesAndContents = await globPaths('**/config/**', {cwd});
	assert.deepEqual(directoriesAndContents.sort(), ['nested/config', 'nested/config/file.js']);
	assert.deepEqual(await globPaths('plain/config/**', {cwd}), []);
	const includingExactFiles = await globPaths(['**/config/**', '**/config'], {cwd});
	assert.deepEqual(includingExactFiles.sort(), ['nested/config', 'nested/config/file.js', 'plain/config']);
});

test('deduplicates overlapping matches with equivalent separators and current-directory segments', async t => {
	const cwd = createDirectory(t);
	await fs.mkdir(path.join(cwd, 'src'));
	await fs.writeFile(path.join(cwd, 'src', 'file.js'), '');
	assert.deepEqual(await globPaths(['src/', '*/'], {cwd}), ['src/']);
	assert.deepEqual(await globPaths(['src/*.js', 'src//*.js', 'src/./*.js'], {cwd}), ['src/file.js']);
});

test('rejects parent segments after wildcard segments', async t => {
	const cwd = createDirectory(t);
	await assert.rejects(globPaths('*/../*.txt', {cwd}), {message: 'Place parent directory segments before glob syntax.'});
});

test('preserves literal spelling around braces during classification and expansion', async t => {
	const cwd = createDirectory(t);
	const characters = ['\'', '`', '\u{A0}', '\u{FEFF}', ...((process.platform === 'win32') ? [] : ['"'])];

	const suffix = 'notes{draft}';
	const lookalike = `report${suffix}.pdf`;
	await fs.writeFile(path.join(cwd, lookalike), '');

	for (const character of characters) {
		const prefix = `report${character}${suffix}`;
		const literal = `${prefix}.pdf`;
		await fs.writeFile(path.join(cwd, literal), ''); // eslint-disable-line no-await-in-loop
		assert.equal(isDynamicPattern(literal), false);
		assert.deepEqual(await globPaths(literal, {cwd}), [literal]); // eslint-disable-line no-await-in-loop
		assert.deepEqual(await globPaths(`${prefix}.{pdf,txt}`, {cwd}), [literal]); // eslint-disable-line no-await-in-loop
		assert.deepEqual(await globPaths(`${prefix}*.pdf`, {cwd}), [literal]); // eslint-disable-line no-await-in-loop
	}
});

test('residual braces do not become a regular expression quantifier', async t => {
	const cwd = createDirectory(t);
	await Promise.all(['report{2}.pdf', 'reportt.pdf'].map(file => fs.writeFile(path.join(cwd, file), '')));
	assert.deepEqual(await globPaths('report{2}*.pdf', {cwd}), ['report{2}.pdf']);
});

test('searches an explicit symlink base with literal braces', async t => {
	const cwd = createDirectory(t);
	const target = path.join(cwd, 'target');
	await fs.mkdir(target);
	await fs.writeFile(path.join(target, 'keep.txt'), '');
	await fs.symlink(target, path.join(cwd, 'link{draft}'), 'dir');
	assert.deepEqual(await globPaths('link{draft}/*.txt', {cwd, followSymbolicLinks: false}), ['link{draft}/keep.txt']);
});

test('rejects an explicit glob base whose backslash the walker would change', async t => {
	if (process.platform === 'win32') {
		t.skip('backslashes are path separators on Windows');
		return;
	}

	const cwd = createDirectory(t);
	const directory = path.join(cwd, String.raw`dir\name`);
	await fs.mkdir(directory);
	await fs.writeFile(path.join(directory, 'keep.txt'), '');
	const pattern = `${convertPathToPattern(directory)}/*.txt`;
	await t.assert.rejects(globPaths(pattern, {cwd}), {message: 'Glob search bases cannot contain backslashes on this platform.'});
	const filePath = path.join(directory, 'keep.txt');
	t.assert.deepStrictEqual(await globPaths(convertPathToPattern(filePath), {cwd}), [filePath]);
});

test('keeps current directory segments inside a literal parent prefix', async t => {
	const cwd = createDirectory(t);
	await fs.mkdir(path.join(cwd, 'nested'));
	await fs.writeFile(path.join(cwd, 'keep.txt'), '');
	const paths = await globPaths('nested/.././/keep*.txt', {cwd});
	assert.deepEqual(paths.map(file => path.resolve(cwd, file)), [path.join(cwd, 'keep.txt')]);
});

test('matches literal parentheses after a wildcard directory', async t => {
	const cwd = createDirectory(t);
	const directory = path.join(cwd, 'folder');
	await fs.mkdir(directory);
	await Promise.all(['Movie (2014).png', 'Movie 2014.png'].map(file => fs.writeFile(path.join(directory, file), '')));
	assert.deepEqual(await globPaths('*/Movie (2014).png', {cwd}), ['folder/Movie (2014).png']);
});

test('normalizes current directory segments after a wildcard directory', async t => {
	const cwd = createDirectory(t);
	const directory = path.join(cwd, 'folder');
	await fs.mkdir(directory);
	await fs.writeFile(path.join(directory, 'keep.txt'), '');
	assert.deepEqual(await globPaths('*/./keep.txt', {cwd}), ['folder/keep.txt']);
});

test('rejects extglobs and regular expression groups', async t => {
	const cwd = createDirectory(t);
	await assert.rejects(globPaths('?(file).txt', {cwd}), {message: 'Extglobs and regular expression groups are not supported.'});
	await assert.rejects(globPaths('(file|other).txt', {cwd}), {message: 'Extglobs and regular expression groups are not supported.'});
});

test('rejects bracket classes and matches escaped brackets literally', async t => {
	const cwd = createDirectory(t);
	await fs.mkdir(path.join(cwd, 'd'));
	await Promise.all(['reporta.txt', 'reportb.txt', 'report[ab].txt', 'd/file'].map(file => fs.writeFile(path.join(cwd, file), '')));
	const error = {message: 'Escape literal brackets. Bracket classes are not supported.'};
	await assert.rejects(globPaths('report[ab].txt', {cwd}), error);
	await assert.rejects(globPaths('**/d[.-0]file', {cwd}), error);
	assert.deepEqual(await globPaths(String.raw`report\[ab\].txt`, {cwd}), ['report[ab].txt']);
});
