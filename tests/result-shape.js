import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import process from 'node:process';
import fastGlob from 'fast-glob';
import {temporaryDirectory} from 'tempy';
import {
	convertPathToPattern,
	globby,
	globbySync,
	globbyStream,
} from '../index.js';
import {isUnique, runGlobby, writeFile} from './_utilities.js';

// The tests here bring their own tree, so they do not wait for another test file's fixture to exist.
const createFixture = () => {
	const directory = temporaryDirectory();
	for (const name of ['a.tmp', 'b.tmp']) {
		fs.writeFileSync(path.join(directory, name), '');
	}

	return directory;
};

test('gitignore option and objectMode option', async () => {
	const result = await runGlobby('fixtures/gitignore/*', {gitignore: true, objectMode: true});
	assert.strictEqual(result.length, 1);
	assert.ok(result[0].path);
});

test('unique when using objectMode option', async () => {
	const result = await runGlobby(['a.tmp', '*.tmp'], {cwd: createFixture(), objectMode: true});
	assert.strictEqual(result.length, 2);
	assert.ok(isUnique(result.map(({path: filePath}) => filePath)));
});

// A negation between two positive patterns makes two searches, so the two spellings of one file arrive one per search. They are one result either way, and the spelling read back is the one the search that found it first used, which the stream does not settle the same way.
// The key a relative result is given is the base and the path. The base of the filesystem root already ends in the separator, so joining them by hand gave `//…`, which never matched the absolute spelling of the same file, and the file came back twice.
test('a file found by a relative and an absolute pattern from the filesystem root is one result', async () => {
	const directory = createFixture();
	const {root} = path.parse(directory);
	const relativeToRoot = convertPathToPattern(path.relative(root, directory));
	const patterns = [`${relativeToRoot}/a.tmp`, '!missing.tmp', convertPathToPattern(path.join(directory, 'a.tmp'))];

	const options = {cwd: root};
	for (const result of [globbySync(patterns, options), await globby(patterns, options), await globbyStream(patterns, options).toArray()]) {
		assert.deepStrictEqual(result.map(file => path.resolve(root, file)), [path.join(directory, 'a.tmp')]);
	}
});

test('normalizing directory results preserves filesystem roots', t => {
	const roots = ['/', 'C:/', '//server/share'];
	// Exercise Windows absolute-path recognition while keeping the filesystem and cwd native.
	t.mock.method(path, 'isAbsolute', path.win32.isAbsolute);
	t.mock.method(fastGlob, 'sync', (_patterns, options) => {
		const paths = [...roots, '//server/share/', 'folder/'].map(value => options.markDirectories ? `${value}/` : value);
		return options.objectMode ? paths.map(value => ({path: value})) : paths;
	});

	for (const objectMode of [false, true]) {
		for (const markDirectories of [false, true]) {
			const result = globbySync('*', {
				expandDirectories: false,
				onlyDirectories: true,
				objectMode,
				markDirectories,
			});
			assert.deepStrictEqual(result.map(value => value.path ?? value), [
				'/',
				'C:/',
				markDirectories ? '//server/share/' : '//server/share',
				markDirectories ? 'folder/' : 'folder',
			]);
		}
	}
});

test('a file reached by a path that steps out of the cwd is one result', async () => {
	const parent = temporaryDirectory();
	const cwd = path.join(parent, 'child');
	writeFile(path.join(cwd, 'src', 'a.tmp'));
	const expected = [path.join(cwd, 'src', 'a.tmp')];
	const resolve = files => files.map(file => path.resolve(cwd, file));

	for (const patterns of [
		['src', '../child/src'],
		['../child/src', 'src'],
		['../child/src/a.tmp', 'src/a.tmp'],
	]) {
		const options = {cwd};
		assert.deepStrictEqual(resolve(globbySync(patterns, options)), expected);
		// eslint-disable-next-line no-await-in-loop
		assert.deepStrictEqual(resolve(await globby(patterns, options)), expected);
		// eslint-disable-next-line no-await-in-loop
		assert.deepStrictEqual(resolve(await globbyStream(patterns, options).toArray()), expected);
	}
});
test('a file found by a relative and by an absolute pattern is one result', async () => {
	const directory = createFixture();
	const root = convertPathToPattern(directory);
	const expected = [path.join(directory, 'a.tmp'), path.join(directory, 'b.tmp')];
	const resolve = files => files.map(file => path.resolve(directory, file)).sort();

	for (const patterns of [
		['*.tmp', '!missing.tmp', `${root}/*.tmp`],
		[`${root}/*.tmp`, '!missing.tmp', '*.tmp'],
		['*.tmp', '!missing.tmp', `${root}/b.tmp`, '!missing-again', `${root}/*.tmp`],
	]) {
		const options = {cwd: directory};
		assert.deepStrictEqual(resolve(globbySync(patterns, options)), expected);
		// eslint-disable-next-line no-await-in-loop
		assert.deepStrictEqual(resolve(await globby(patterns, options)), expected);
		// eslint-disable-next-line no-await-in-loop
		assert.deepStrictEqual(resolve(await globbyStream(patterns, options).toArray()), expected);
	}
});

for (const objectMode of [false, true]) {
	for (const unique of [false, true]) {
		test(`absolute results are unique across relative and absolute glob tasks with objectMode: ${objectMode}, unique: ${unique}`, async () => {
			const directory = createFixture();
			const patterns = ['*.tmp', '!missing.tmp', `${convertPathToPattern(directory)}/*.tmp`];
			const expected = ['a.tmp', 'b.tmp'].map(name => path.join(directory, name).split(path.sep).join('/'));
			const result = await runGlobby(patterns, {
				cwd: directory,
				absolute: true,
				objectMode,
				unique,
			});
			assert.deepStrictEqual(result.map(entry => entry.path ?? entry).sort(), expected);
		});
	}
}

test('an entry carries the same path the string form returns', async () => {
	const directory = temporaryDirectory();
	fs.mkdirSync(path.join(directory, 'src'), {recursive: true});
	fs.writeFileSync(path.join(directory, 'src', 'a.js'), '');
	const options = {cwd: directory, onlyFiles: false, markDirectories: true};

	const entries = await runGlobby('**/*', {...options, objectMode: true});
	const strings = await runGlobby('**/*', options);

	assert.deepStrictEqual(entries.map(({path: filePath}) => filePath).sort(), strings.sort());
	assert.ok(strings.includes('src/'));
});

// A trailing separator is what `markDirectories` asks for, and the only thing that tells a directory apart in the string form, so it is kept while two spellings of one path still come back as one. A `(` opens a group in a pattern whatever it follows, so a globstar followed by one names a pattern and not a directory. Reading it as a directory expanded the pattern to the contents of the directories it does name, so `a**/!(a)` answered with the files inside them where the pattern names the directories.
test('a group after a globstar is not expanded', async () => {
	const directory = temporaryDirectory();
	fs.mkdirSync(path.join(directory, 'a', 'deep'), {recursive: true});
	fs.mkdirSync(path.join(directory, 'b'), {recursive: true});
	fs.writeFileSync(path.join(directory, 'a', 'deep', 'x.js'), '');
	fs.writeFileSync(path.join(directory, 'a', 'z.js'), '');
	fs.writeFileSync(path.join(directory, 'b', 'y.js'), '');

	assert.deepStrictEqual(await runGlobby('a**/!(a)', {cwd: directory}), ['a/z.js']);
	assert.deepStrictEqual(await runGlobby('a**/!(a)', {cwd: directory, onlyFiles: false}), ['a', 'a/deep', 'a/z.js']);
	assert.deepStrictEqual(await runGlobby('**/@(a|b)', {cwd: directory}), []);
	assert.deepStrictEqual(await runGlobby('**/+(a)', {cwd: directory, onlyFiles: false}), ['a']);

	// A name that is a directory is still expanded, including one that holds a parenthesis escaped, which is a name rather than a group.
	fs.mkdirSync(path.join(directory, 'c', '(d)'), {recursive: true});
	fs.writeFileSync(path.join(directory, 'c', '(d)', 'inside.js'), '');
	assert.deepStrictEqual(await runGlobby(String.raw`**/\(d\)`, {cwd: directory}), ['c/(d)/inside.js']);
	assert.deepStrictEqual(await runGlobby('**/deep', {cwd: directory}), ['a/deep/x.js']);
});

test('markDirectories ends every directory with a separator', async () => {
	const directory = temporaryDirectory();
	fs.mkdirSync(path.join(directory, 'b', 'c'), {recursive: true});
	fs.writeFileSync(path.join(directory, 'b', 'top.js'), '');
	const options = {cwd: directory, onlyFiles: false, markDirectories: true};

	const all = await runGlobby('**', options);
	assert.deepStrictEqual(all.sort(), ['b/', 'b/c/', 'b/top.js']);
	assert.deepStrictEqual(await runGlobby('b/./*', options), ['b/c/', 'b/top.js']);

	const absolute = await runGlobby(`${convertPathToPattern(directory)}/**`, options);
	assert.deepStrictEqual(absolute.map(file => path.relative(directory, file).split(path.sep).join('/') + (file.endsWith('/') ? '/' : '')).sort(), ['b/', 'b/c/', 'b/top.js']);

	// Two spellings of one directory are still one result, spelled the way the option asks for.
	assert.deepStrictEqual(await runGlobby(['b', 'b/', '*/'], {...options, expandDirectories: false}), ['b/']);
	assert.deepStrictEqual(await runGlobby(['b', 'b/', '*/'], {...options, expandDirectories: false, markDirectories: false}), ['b']);
});

// A result is normalized so that one path reads one way, but a separator is always a forward slash, as on Windows too the matcher and fast-glob spell a path with one.
test('a normalized result keeps forward slashes', async () => {
	const directory = temporaryDirectory();
	fs.mkdirSync(path.join(directory, 'b', 'c'), {recursive: true});
	fs.writeFileSync(path.join(directory, 'b', 'c', 'd.js'), '');

	assert.deepStrictEqual(await runGlobby(['**/*.js', 'b/./c/*.js'], {cwd: directory}), ['b/c/d.js']);
});

// A path that starts with two slashes is a UNC path on Windows, `//server/share`, and the pair is part of its name, so normalizing a result must not fold it into one.
test('a result keeps a leading pair of slashes', async t => {
	if (path.sep === '\\') {
		t.skip('Windows path semantics');
		return;
	}

	const directory = temporaryDirectory();
	fs.writeFileSync(path.join(directory, 'a.js'), '');

	assert.deepStrictEqual(await runGlobby(`/${convertPathToPattern(directory)}/*.js`), [`/${directory}/a.js`]);
});

test('stats option returns Entry objects with stats', async () => {
	const result = await runGlobby('*.tmp', {cwd: createFixture(), stats: true});
	assert.strictEqual(result.length, 2);
	for (const entry of result) {
		assert.ok(entry.path);
		assert.ok(entry.name);
		assert.ok(entry.stats.isFile());
	}
});

// A leading `!` opens an extglob in a pattern, so `!(a)` names every directory but `a`. Reading the sign as a negation made the directory check look for a directory called `(a)`, and finding one, expand the pattern to its contents, which is what the caller did not ask for.
test('an extglob that opens with a negation sign is not expanded', async () => {
	const directory = temporaryDirectory();
	for (const name of ['a', 'b', '(a)']) {
		fs.mkdirSync(path.join(directory, name), {recursive: true});
		fs.writeFileSync(path.join(directory, name, 'inner.js'), '');
	}

	assert.deepStrictEqual(await runGlobby('!(a)', {cwd: directory, onlyFiles: false}), ['(a)', 'b']);
	assert.deepStrictEqual(await runGlobby('!(b)', {cwd: directory, onlyFiles: false}), ['(a)', 'a']);
	assert.deepStrictEqual(await runGlobby('!(a)', {cwd: directory}), []);

	// An ignore pattern is where a leading `!` does negate, and there the sign is looked through: the pattern names the directory `a` however it is written. The traversal reports the two names in whatever order the directory hands them over, so they are sorted before they are compared.
	const result = await runGlobby(['**/*', '!a'], {cwd: directory, ignore: ['!(a)'], expandDirectories: false});
	assert.deepStrictEqual(result.sort(), ['(a)/inner.js', 'b/inner.js']);
});

// The search is asked for paths relative to the cwd, which is what it can spell without reading a separator it should not. `fast-glob` makes a path absolute by joining the two and unixifying the result, and unixifying turns every backslash in a name into a separator, so a file in a directory called `a\b` came back at `a/b`, which is a path that is not there. The absolute form is spelled from the relative one here instead.
test('the absolute form of a name holding a backslash is the name that is there', async () => {
	const directory = temporaryDirectory();
	const named = String.raw`a\b`;
	fs.mkdirSync(path.join(directory, named, 'c'), {recursive: true});
	fs.writeFileSync(path.join(directory, named, 'keep.js'), '');
	fs.writeFileSync(path.join(directory, named, 'c', 'keep.js'), '');
	fs.writeFileSync(path.join(directory, 'keep.js'), '');

	const found = await runGlobby('**/*', {cwd: directory, absolute: true});
	assert.deepStrictEqual(found.sort(), [
		path.join(directory, named, 'c', 'keep.js'),
		path.join(directory, named, 'keep.js'),
		path.join(directory, 'keep.js'),
	].sort());

	for (const file of found) {
		assert.ok(fs.existsSync(file), `${file} is a path that is there`);
	}
});

// A stream reports what went wrong rather than ending quietly: a search that throws has not answered, and a caller waiting on the stream is owed the error rather than an empty list.
test('a stream reports an error from the search', async () => {
	const directory = temporaryDirectory();
	fs.writeFileSync(path.join(directory, 'a.js'), '');

	// The search reads the tree with the callback form, so that is the one that is taken away.
	const unreadable = Object.assign(new Error('the directory cannot be read'), {code: 'EACCES'});
	const fs_ = {
		...fs,
		readdir(filePath, options, callback) {
			process.nextTick(() => (typeof options === 'function' ? options : callback)(unreadable));
			return undefined;
		},
	};

	const entries = [];
	await assert.rejects(
		async () => {
			for await (const entry of globbyStream('**/*', {cwd: directory, fs: fs_})) {
				entries.push(entry);
			}
		},
		/the directory cannot be read/u,
		'the stream reports the error',
	);

	assert.deepStrictEqual(entries, [], 'the search failed before it yielded anything');

	await assert.rejects(globby('**/*', {cwd: directory, fs: fs_}), /the directory cannot be read/u, 'the promise form reports the same error');
});
