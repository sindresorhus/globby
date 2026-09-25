import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {temporaryDirectory} from 'tempy';
import {globby, globbyStream} from '../index.js';
import {
	createContextAwareFs,
	setGitConfigGlobal,
	createGlobalGitignoreConfig,
} from './_utilities.js';

test('globalGitignore option - globby requires async stat when a custom fs is provided', async t => {
	const subdirectory = path.join(temporaryDirectory(), 'virtual', 'sub');
	const {configFile} = createGlobalGitignoreConfig('/build\n');
	const fsImplementation = createContextAwareFs();
	setGitConfigGlobal(t, configFile);
	fsImplementation.stat = undefined;
	fsImplementation.statSync = undefined;
	fsImplementation.promises.stat = undefined;

	await assert.rejects(async () => {
		await globby('**/*', {cwd: subdirectory, fs: fsImplementation, globalGitignore: true});
	}, {
		message: 'The `globalGitignore` option in `globby()` and `globbyStream()` requires `fs.promises.stat`, `fs.stat`, or `fs.statSync` when a custom `fs` is provided.',
	});
});

test('globalGitignore option - globbyStream requires async stat when a custom fs is provided', async t => {
	const subdirectory = path.join(temporaryDirectory(), 'virtual', 'sub');
	const {configFile} = createGlobalGitignoreConfig('/build\n');
	const fsImplementation = createContextAwareFs();
	setGitConfigGlobal(t, configFile);
	fsImplementation.stat = undefined;
	fsImplementation.statSync = undefined;
	fsImplementation.promises.stat = undefined;

	await assert.rejects(async () => Array.fromAsync(globbyStream('**/*', {cwd: subdirectory, fs: fsImplementation, globalGitignore: true})), {
		message: 'The `globalGitignore` option in `globby()` and `globbyStream()` requires `fs.promises.stat`, `fs.stat`, or `fs.statSync` when a custom `fs` is provided.',
	});
});

// The async half asks a custom fs that offers only `statSync` with that, the same as the sync half.
test('globalGitignore option - globby accepts a custom fs that only offers statSync', async t => {
	const cwd = temporaryDirectory();
	const {configFile} = createGlobalGitignoreConfig('*.log\n');
	const fsImplementation = createContextAwareFs();
	setGitConfigGlobal(t, configFile);
	fsImplementation.stat = undefined;
	fsImplementation.promises.stat = undefined;
	fs.writeFileSync(path.join(cwd, 'a.js'), '');
	fs.writeFileSync(path.join(cwd, 'a.log'), '');

	assert.deepStrictEqual(await globby('**/*', {cwd, fs: fsImplementation, globalGitignore: true}), ['a.js']);
});
