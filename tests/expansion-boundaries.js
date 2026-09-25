import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import fastGlob from 'fast-glob';
import {temporaryDirectory} from 'tempy';
import {convertPathToPattern, generateGlobTasks, generateGlobTasksSync} from '../index.js';
import {runGlobby} from './_utilities.js';

for (const pattern of ['prefix**/target', '***/target', String.raw`\**/target`, '*/../**/target']) {
	test(`directory expansion requires a globstar segment without stepping out of a wildcard: ${pattern}`, async () => {
		const options = {cwd: 'fixtures'};
		assert.deepStrictEqual(generateGlobTasksSync(pattern, options)[0].patterns, [pattern]);
		const tasks = await generateGlobTasks(pattern, options);
		assert.deepStrictEqual(tasks[0].patterns, [pattern]);
	});
}

test('a wildcard ending in two stars does not expand matched directories', async t => {
	const cwd = temporaryDirectory();
	t.after(() => {
		fs.rmSync(cwd, {recursive: true, force: true});
	});
	fs.mkdirSync(path.join(cwd, 'prefix-one/target'), {recursive: true});
	fs.mkdirSync(path.join(cwd, 'prefix-two'), {recursive: true});
	fs.writeFileSync(path.join(cwd, 'prefix-one/target/nested.txt'), '');
	fs.writeFileSync(path.join(cwd, 'prefix-two/target'), '');
	assert.deepStrictEqual(await runGlobby('prefix**/target', {cwd}), ['prefix-two/target']);
});

test('directory expansion enters a symlinked cwd without following descendant links', async t => {
	const directory = temporaryDirectory();
	t.after(() => {
		fs.rmSync(directory, {recursive: true, force: true});
	});
	const realCwd = path.join(directory, 'real');
	const cwd = path.join(directory, 'link');
	fs.mkdirSync(path.join(realCwd, 'nested'), {recursive: true});
	fs.writeFileSync(path.join(realCwd, 'keep.js'), '');
	fs.writeFileSync(path.join(realCwd, 'nested', 'keep.js'), '');
	fs.symlinkSync(realCwd, cwd, 'junction');
	fs.symlinkSync(path.join(realCwd, 'nested'), path.join(realCwd, 'alias'), 'junction');

	for (const pattern of ['.', './']) {
		// eslint-disable-next-line no-await-in-loop
		const result = await runGlobby(pattern, {cwd, followSymbolicLinks: false});
		assert.deepStrictEqual(result.toSorted(), ['keep.js', 'nested/keep.js']);
	}

	assert.deepStrictEqual(await runGlobby(['**/*', '!.'], {cwd, followSymbolicLinks: false}), []);
});

test('an escaped literal directory expands to its files', async t => {
	const cwd = temporaryDirectory();
	t.after(() => {
		fs.rmSync(cwd, {recursive: true, force: true});
	});
	const names = ['[project]', '(project)', '{project,other}', '!project', ...((path.sep === '/') ? [String.raw`a\b`] : [])];

	for (const name of names) {
		fs.mkdirSync(path.join(cwd, name));
		fs.writeFileSync(path.join(cwd, name, 'inside.js'), '');
		const pattern = convertPathToPattern(name);
		// eslint-disable-next-line no-await-in-loop
		assert.deepStrictEqual(await runGlobby(pattern, {cwd}), [`${name}/inside.js`]);

		// Exclusions use the same directory expansion, including when the positive pattern starts inside that directory.
		// eslint-disable-next-line no-await-in-loop
		assert.deepStrictEqual(await runGlobby(`${pattern}/**`, {cwd, ignore: [pattern]}), []);
		// eslint-disable-next-line no-await-in-loop
		assert.deepStrictEqual(await runGlobby([`${pattern}/**`, `!${pattern}`], {cwd}), []);
	}

	assert.deepStrictEqual(await runGlobby(convertPathToPattern('./[project]'), {cwd}), ['[project]/inside.js']);
});

test('a converted literal path can step out of an escaped directory', async t => {
	const cwd = temporaryDirectory();
	t.after(() => {
		fs.rmSync(cwd, {recursive: true, force: true});
	});
	fs.mkdirSync(path.join(cwd, '[project]'));
	fs.mkdirSync(path.join(cwd, 'src'));
	fs.writeFileSync(path.join(cwd, 'src/keep.js'), '');
	const pattern = convertPathToPattern('[project]/../src');

	assert.deepStrictEqual(await runGlobby(pattern, {cwd}), ['src/keep.js']);
	for (const generateTasks of [generateGlobTasks, generateGlobTasksSync]) {
		// eslint-disable-next-line no-await-in-loop
		const tasks = await generateTasks(pattern, {cwd});
		assert.deepStrictEqual(tasks[0].patterns, [pattern, 'src/**']);
	}

	assert.deepStrictEqual(await runGlobby('src/**', {cwd, ignore: pattern}), []);
	assert.deepStrictEqual(await runGlobby(['src/**', `!${pattern}`], {cwd}), []);
});

test('Windows path conversion does not make a wildcard parent step literal', async t => {
	const cwd = temporaryDirectory();
	t.after(() => {
		fs.rmSync(cwd, {recursive: true, force: true});
	});
	fs.mkdirSync(path.join(cwd, 'src'));
	fs.writeFileSync(path.join(cwd, 'src/keep.js'), '');
	// Use the real Windows converter, which leaves stars and question marks unchanged, without requiring a Windows filesystem.
	t.mock.method(fastGlob, 'convertPathToPattern', fastGlob.win32.convertPathToPattern);

	for (const pattern of ['*/../src', '**/../src', '?/../src']) {
		for (const generateTasks of [generateGlobTasks, generateGlobTasksSync]) {
			// eslint-disable-next-line no-await-in-loop
			const tasks = await generateTasks(pattern, {cwd});
			assert.deepStrictEqual(tasks[0].patterns, [pattern]);
		}
	}
});

for (const {pattern, literalDirectory, matchedDirectory} of [
	{pattern: String.raw`[\a]`, literalDirectory: '[a]', matchedDirectory: 'a'},
	{pattern: String.raw`\{x\}/[\a]`, literalDirectory: '{x}/[a]', matchedDirectory: '{x}/a'},
	{pattern: String.raw`\(x\)(a)`, literalDirectory: '(x)(a)', matchedDirectory: '(x)a'},
]) {
	test(`escapes beside active glob syntax do not name a literal directory: ${pattern}`, async t => {
		const cwd = temporaryDirectory();
		t.after(() => {
			fs.rmSync(cwd, {recursive: true, force: true});
		});
		fs.mkdirSync(path.join(cwd, literalDirectory), {recursive: true});
		fs.mkdirSync(path.join(cwd, matchedDirectory), {recursive: true});
		fs.writeFileSync(path.join(cwd, matchedDirectory, 'inside.js'), '');
		assert.deepStrictEqual(await runGlobby(pattern, {cwd}), []);
	});
}
