/* eslint-disable n/prefer-promises/fs -- Fast-glob's custom directory reader takes a callback. */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {temporaryDirectory} from 'tempy';
import {
	convertPathToPattern,
	generateGlobTasks,
	generateGlobTasksSync,
	globby,
	globbySync,
	globbyStream,
} from '../index.js';
import {globPaths} from '../paths.js';
import {runGlobby, writeFile} from './_utilities.js';

const createArchive = testContext => {
	const root = temporaryDirectory();
	testContext.after(() => {
		fs.rmSync(root, {recursive: true, force: true});
	});
	const cwd = path.join(root, 'project');
	const name = 'archive.zip';
	const prefix = name + path.sep;
	const archive = path.join(cwd, name);
	const contents = path.join(root, 'contents');
	writeFile(archive);
	writeFile(path.join(cwd, 'ordinary.js'));
	writeFile(path.join(contents, 'first.js'));
	writeFile(path.join(contents, 'nested/second.txt'));
	const actualPath = filePath => {
		const relative = path.relative(cwd, filePath);
		if (relative === name) {
			return contents;
		}

		return relative.startsWith(prefix) ? path.join(contents, relative.slice(prefix.length)) : filePath;
	};

	const adapter = {
		statSync: filePath => fs.statSync(actualPath(filePath)),
		readdirSync: (directory, options) => fs.readdirSync(actualPath(directory), options),
		readdir(directory, options, callback) {
			fs.readdir(actualPath(directory), options, callback);
		},
		readFileSync: (filePath, encoding) => fs.readFileSync(actualPath(filePath), encoding),
	};
	return {
		cwd, archive, contents, actualPath, adapter,
	};
};

for (const {name, pattern, options, expected} of [
	{name: 'plain directory name', pattern: 'archive.zip', expected: ['archive.zip/first.js', 'archive.zip/nested/second.txt']},
	{name: 'trailing separator', pattern: 'archive.zip/', expected: ['archive.zip/first.js', 'archive.zip/nested/second.txt']},
	{name: 'leading current-directory segment', pattern: './archive.zip', expected: ['archive.zip/first.js', 'archive.zip/nested/second.txt']},
	{name: 'mixed file and directory patterns', pattern: ['ordinary.js', 'archive.zip'], expected: ['archive.zip/first.js', 'archive.zip/nested/second.txt', 'ordinary.js']},
	{
		name: 'file-name list expansion', pattern: 'archive.zip', options: {expandDirectories: ['second.txt']}, expected: ['archive.zip/nested/second.txt'],
	},
	{
		name: 'extension expansion', pattern: 'archive.zip', options: {expandDirectories: {extensions: ['.js']}}, expected: ['archive.zip/first.js'],
	},
	{
		name: 'limited-depth search', pattern: 'archive.zip', options: {deep: 1}, expected: ['archive.zip/first.js'],
	},
	{
		name: 'only directories with markings', pattern: 'archive.zip', options: {onlyDirectories: true, markDirectories: true}, expected: ['archive.zip/', 'archive.zip/nested/'],
	},
	{
		name: 'only the directory itself with expansion disabled', pattern: 'archive.zip', options: {onlyDirectories: true, expandDirectories: false}, expected: ['archive.zip'],
	},
	{
		name: 'files only with expansion disabled', pattern: 'archive.zip', options: {expandDirectories: false}, expected: [],
	},
]) {
	test(`a stat-only filesystem expands or returns an overlaid directory with ${name}`, async t => {
		const {cwd, adapter} = createArchive(t);
		const result = await runGlobby(pattern, {
			cwd, fs: adapter, followSymbolicLinks: false, ...options,
		});
		assert.deepStrictEqual(result.sort(), expected);
	});
}

test('an absolute archive pattern expands when links are disabled', async t => {
	const {cwd, archive, adapter} = createArchive(t);
	const pattern = convertPathToPattern(archive);
	const archivePath = archive.split(path.sep).join('/');
	const result = await runGlobby(pattern, {cwd, fs: adapter, followSymbolicLinks: false});
	assert.deepStrictEqual(result.sort(), [`${archivePath}/first.js`, `${archivePath}/nested/second.txt`]);
});

test('task generation uses the virtual directory for file expansion and exclusions', async t => {
	const {cwd, adapter} = createArchive(t);
	const options = {
		cwd, fs: adapter, followSymbolicLinks: false, ignore: 'archive.zip',
	};
	const tasks = await generateGlobTasks('archive.zip', options);
	const tasksSync = generateGlobTasksSync('archive.zip', options);
	for (const [task] of [tasks, tasksSync]) {
		assert.deepStrictEqual(task.patterns, ['archive.zip', 'archive.zip/**']);
		assert.deepStrictEqual(task.options.ignore, ['archive.zip', 'archive.zip/**']);
	}
});

test('a virtual archive exclusion also excludes a search starting inside it', async t => {
	const {cwd, adapter} = createArchive(t);
	assert.deepStrictEqual(await runGlobby('archive.zip/*.js', {
		cwd, fs: adapter, ignore: 'archive.zip', followSymbolicLinks: false,
	}), []);
});

test('an ordered virtual directory negation can restore an exact virtual file', async t => {
	const {cwd, adapter} = createArchive(t);
	assert.deepStrictEqual(await runGlobby(['archive.zip', '!archive.zip', 'archive.zip/nested/second.txt'], {
		cwd, fs: adapter, followSymbolicLinks: false,
	}), ['archive.zip/nested/second.txt']);
});

test('an explicit virtual file can be found using only stat', async t => {
	const {cwd, adapter} = createArchive(t);
	assert.deepStrictEqual(await runGlobby('archive.zip/first.js', {
		cwd, fs: adapter, expandDirectories: false,
	}), ['archive.zip/first.js']);
});

test('stats describe the virtual archive directory and its children', async t => {
	const {cwd, adapter} = createArchive(t);
	const options = {
		cwd, fs: adapter, followSymbolicLinks: false, stats: true, onlyFiles: false,
	};
	const results = await Promise.all([
		globby('archive.zip', options),
		globbySync('archive.zip', options),
		globbyStream('archive.zip', options).toArray(),
	]);

	for (const result of results) {
		const directories = result.filter(entry => entry.stats.isDirectory()).map(entry => entry.path).sort();
		const files = result.filter(entry => entry.stats.isFile()).map(entry => entry.path).sort();
		assert.deepStrictEqual(directories, ['archive.zip', 'archive.zip/nested']);
		assert.deepStrictEqual(files, ['archive.zip/first.js', 'archive.zip/nested/second.txt']);
	}
});

test('an explicit custom ignore file inside a stat-only archive is read', async t => {
	const {cwd, contents, adapter} = createArchive(t);
	writeFile(path.join(contents, '.customignore'), '*.js\n');
	assert.deepStrictEqual(await runGlobby('archive.zip', {
		cwd, fs: adapter, followSymbolicLinks: false, ignoreFiles: 'archive.zip/.customignore',
	}), ['archive.zip/nested/second.txt']);
});

test('an explicit lstat takes precedence over the stat-only archive fallback', async t => {
	const {cwd, adapter} = createArchive(t);
	assert.deepStrictEqual(await runGlobby('archive.zip', {
		cwd,
		fs: {...adapter, lstatSync: fs.lstatSync},
		followSymbolicLinks: false,
	}), ['archive.zip']);
});

test('globPaths honors a stat-only adapter that hides a native file from exact matches', async t => {
	const {cwd, adapter} = createArchive(t);
	const custom = {
		...adapter,
		statSync(filePath) {
			return path.basename(filePath) === 'ordinary.js' ? fs.statSync(path.join(cwd, 'missing.js')) : adapter.statSync(filePath);
		},
	};
	assert.deepStrictEqual(await globPaths(['ordinary.js', 'archive.zip/first.js'], {cwd, fs: custom}), ['archive.zip/first.js']);
});

test('the archive override continues working when following symbolic links', async t => {
	const {cwd, adapter} = createArchive(t);
	const result = await runGlobby('archive.zip', {
		cwd, fs: adapter, followSymbolicLinks: true, onlyDirectories: true,
	});
	assert.deepStrictEqual(result.sort(), ['archive.zip', 'archive.zip/nested']);
});

test('an actual symbolic link is kept as a link by a stat-only filesystem', {skip: path.sep !== '/'}, async t => {
	const {cwd, adapter} = createArchive(t);
	writeFile(path.join(cwd, 'native/child.js'));
	fs.symlinkSync('native', path.join(cwd, 'alias'), 'dir');
	const result = await runGlobby(['alias', 'archive.zip'], {
		cwd, fs: adapter, followSymbolicLinks: false, onlyFiles: false, stats: true,
	});
	assert.equal(result.find(entry => entry.path === 'alias').stats.isSymbolicLink(), true);
	assert.ok(result.every(entry => !entry.path.startsWith('alias/')));
	assert.ok(result.some(entry => entry.path === 'archive.zip/nested/second.txt'));
});

for (const method of ['promise', 'callback']) {
	test(`an async archive expansion works with a ${method} stat method and no sync method`, async t => {
		const {cwd, adapter, actualPath} = createArchive(t);
		const {statSync, ...asyncAdapter} = adapter;
		if (method === 'promise') {
			asyncAdapter.promises = {stat: filePath => fs.promises.stat(actualPath(filePath))};
		} else {
			asyncAdapter.stat = (filePath, callback) => fs.stat(actualPath(filePath), callback);
		}

		const options = {cwd, fs: asyncAdapter, followSymbolicLinks: false};
		const expected = ['archive.zip/first.js', 'archive.zip/nested/second.txt'];
		const promiseResult = await globby('archive.zip', options);
		const streamResult = await globbyStream('archive.zip', options).toArray();
		assert.deepStrictEqual(promiseResult.sort(), expected);
		assert.deepStrictEqual(streamResult.sort(), expected);
	});
}
