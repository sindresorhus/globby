import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {globby, globbySync, globbyStream} from '../index.js';
import {setEnvironmentVariables, writeFile} from './_utilities.js';

const searches = [
	['async', globby],
	['sync', globbySync],
	['stream', (patterns, options) => globbyStream(patterns, options).toArray()],
];

const createFixture = (t, fileCount = 1) => {
	fs.mkdirSync('.ai-temporary', {recursive: true});
	const directory = fs.mkdtempSync(path.resolve('.ai-temporary/ignore-context-'));
	t.after(() => {
		fs.rmSync(directory, {recursive: true, force: true});
	});
	const repository = path.join(directory, 'repository');
	fs.mkdirSync(path.join(repository, '.git'), {recursive: true});
	const globalIgnorePath = path.join(directory, 'global-ignore');
	const configFile = path.join(directory, 'config');
	writeFile(globalIgnorePath, '*.txt\n');
	writeFile(configFile, `[core]\n\texcludesfile = ${JSON.stringify(globalIgnorePath)}\n`);
	writeFile(path.join(repository, '.gitignore'), '!*.txt\n');
	for (let index = 0; index < fileCount; index++) {
		writeFile(path.join(repository, `data/file-${index}.txt`));
	}

	writeFile(path.join(repository, 'packages/app/keep.txt'));
	setEnvironmentVariables(t, {GIT_CONFIG_GLOBAL: configFile, GIT_CONFIG_NOSYSTEM: '1'});
	return repository;
};

const createRecordingFs = () => {
	const gitChecks = new Map();
	const realpaths = [];
	const recordStat = filePath => {
		if (path.basename(filePath) !== '.git') {
			return;
		}

		const absolutePath = path.resolve(filePath);
		gitChecks.set(absolutePath, (gitChecks.get(absolutePath) ?? 0) + 1);
	};

	const customFs = {
		...fs,
		statSync(filePath, ...arguments_) {
			assert.equal(this, customFs);
			recordStat(filePath);
			return fs.statSync(filePath, ...arguments_);
		},
		realpathSync(filePath, ...arguments_) {
			assert.equal(this, customFs);
			realpaths.push(path.resolve(filePath));
			return fs.realpathSync(filePath, ...arguments_);
		},
	};
	const promises = {
		...fs.promises,
		async stat(filePath, ...arguments_) {
			assert.equal(this, promises);
			recordStat(filePath);
			return fs.promises.stat(filePath, ...arguments_);
		},
	};
	customFs.promises = promises;

	return {fs: customFs, gitChecks, realpaths};
};

for (const [name, search] of searches) {
	test(`${name}: global and local sources share one repository walk from the root and a nested cwd`, async t => {
		const repository = createFixture(t);
		const recording = createRecordingFs();
		const options = {gitignore: true, globalGitignore: true, fs: recording.fs};

		const rootResult = await search('data/*.txt', {cwd: repository, ...options});
		assert.deepStrictEqual(rootResult, ['data/file-0.txt']);
		assert.deepStrictEqual([...recording.gitChecks], [[path.join(repository, '.git'), 1]]);

		recording.gitChecks.clear();
		const cwd = path.join(repository, 'packages/app');
		const nestedResult = await search('*.txt', {cwd, ...options});
		assert.deepStrictEqual(nestedResult, ['keep.txt']);
		assert.deepStrictEqual([...recording.gitChecks], [
			[path.join(cwd, '.git'), 1],
			[path.join(repository, 'packages/.git'), 1],
			[path.join(repository, '.git'), 1],
		]);
	});

	test(`${name}: local negations do not add ancestor realpath calls per result`, async t => {
		const repository = createFixture(t, 40);
		const recording = createRecordingFs();
		const options = {
			cwd: repository,
			gitignore: true,
			globalGitignore: true,
			expandDirectories: false,
			fs: recording.fs,
		};

		const singleResult = await search('data/file-0.txt', options);
		assert.deepStrictEqual(singleResult, ['data/file-0.txt']);
		const singleRealpaths = recording.realpaths.length;
		assert.ok(singleRealpaths > 0, 'the custom filesystem performs path resolution');
		recording.realpaths.length = 0;

		const manyResults = await search('data/*.txt', options);
		assert.deepStrictEqual(manyResults.sort(), Array.from({length: 40}, (_, index) => `data/file-${index}.txt`).sort());
		assert.equal(recording.realpaths.length, singleRealpaths, 'path-resolution work depends on the sources rather than the result count');
	});
}

test('global-only searches discover the repository once without reading local rules', async t => {
	const repository = createFixture(t);
	for (const [, search] of searches) {
		const recording = createRecordingFs();
		const result = await search('data/*.txt', {cwd: repository, globalGitignore: true, fs: recording.fs}); // eslint-disable-line no-await-in-loop
		assert.deepStrictEqual(result, []);
		assert.deepStrictEqual([...recording.gitChecks], [[path.join(repository, '.git'), 1]]);
	}
});
