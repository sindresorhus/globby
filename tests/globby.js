import {Buffer} from 'node:buffer';
import process from 'node:process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test, {before, after} from 'node:test';
import slash from 'slash';
import {temporaryDirectory} from 'tempy';
import {
	globby,
	globbySync,
	globbyStream,
	isDynamicPattern,
	isGitIgnored,
	isGitIgnoredSync,
	isIgnoredByIgnoreFiles,
	isIgnoredByIgnoreFilesSync,
} from '../index.js';
import {
	normalizeDirectoryPatternForFastGlob,
	normalizeAbsolutePatternToRelative,
	getStaticAbsolutePathPrefix,
	normalizeNegativePattern,
} from '../utilities.js';
import {
	PROJECT_ROOT,
	createContextAwareFs,
	createTemporaryGitRepository,
	getPathValues,
	isUnique,
	runGlobby,
} from './_utilities.js';

const originalCwd = process.cwd();
const fixtureDirectoryName = 'tmp';

const cwdDirectoryError = {message: /The `cwd` option must be a path to a directory, got:/u};

// The three APIs report the same files. A file two searches reach by different paths is one result spelled the way the search that found it first spelled it, and a stream does not settle that order the same way as a list of finished searches, so these compare the files and not the spelling. See `runGlobby` for the strict comparison, which every search of one spelling can use.
const runGlobbyResolved = async (patterns, options) => {
	const resolved = result => result.map(filePath => path.resolve(options?.cwd ?? process.cwd(), filePath)).sort();
	const result = await globby(patterns, options);
	assert.deepStrictEqual(resolved(globbySync(patterns, options)), resolved(result), 'globbySync() result is different than globby()');
	assert.deepStrictEqual(resolved(await globbyStream(patterns, options).toArray()), resolved(result), 'globbyStream() result is different than globby()');
	return result;
};

const fixture = [
	'a.tmp',
	'b.tmp',
	'c.tmp',
	'd.tmp',
	'e.tmp',
];

const blockNodeModulesTraversal = directory => {
	const normalizedDirectory = path.normalize(directory);
	const directoryPrefix = `${normalizedDirectory}${path.sep}`;
	const fsPromises = fs.promises;
	const originalReaddir = fs.readdir;
	const originalReaddirSync = fs.readdirSync;
	const originalReaddirPromise = fsPromises.readdir;
	const originalOpendir = fs.opendir;
	const originalOpendirSync = fs.opendirSync;
	const originalOpendirPromise = fsPromises.opendir;

	const toStringPath = value => {
		if (typeof value === 'string') {
			return value;
		}

		if (value instanceof Buffer) {
			return value.toString();
		}

		return value ? String(value) : '';
	};

	const normalizeCandidate = value => {
		const stringPath = toStringPath(value);
		if (!stringPath) {
			return stringPath;
		}

		const absolutePath = path.isAbsolute(stringPath)
			? stringPath
			: path.join(directory, stringPath);
		return path.normalize(absolutePath);
	};

	const shouldBlock = value => {
		if (!value) {
			return false;
		}

		const normalizedPath = normalizeCandidate(value);
		return !normalizedPath || !normalizedPath.startsWith(directoryPrefix) ? false : normalizedPath.split(path.sep).includes('node_modules');
	};

	const createPermissionError = value => {
		const error = new Error('Blocked node_modules traversal');
		error.code = 'EACCES';
		error.path = toStringPath(value);
		return error;
	};

	const wrapCallbackStyle = original => (...args) => {
		let pathValue;
		let options;
		let callback;

		if (args.length === 2) {
			[pathValue, callback] = args;
			options = undefined;
		} else {
			[pathValue, options, callback] = args;
		}

		if (typeof options === 'function') {
			callback = options;
			options = undefined;
		}

		if (shouldBlock(pathValue)) {
			const error = createPermissionError(pathValue);
			queueMicrotask(() => callback(error));
			return;
		}

		const callArguments = options === undefined ? [pathValue, callback] : [pathValue, options, callback];
		return original.apply(fs, callArguments);
	};

	const wrapSync = original => (pathValue, options) => {
		if (shouldBlock(pathValue)) {
			throw createPermissionError(pathValue);
		}

		return options === undefined
			? original.call(fs, pathValue)
			: original.call(fs, pathValue, options);
	};

	const wrapPromise = original => async (pathValue, options) => {
		if (shouldBlock(pathValue)) {
			throw createPermissionError(pathValue);
		}

		return options === undefined
			? original.call(fsPromises, pathValue)
			: original.call(fsPromises, pathValue, options);
	};

	fs.readdir = wrapCallbackStyle(originalReaddir);
	fs.readdirSync = wrapSync(originalReaddirSync);
	fsPromises.readdir = wrapPromise(originalReaddirPromise);
	fs.opendir = wrapCallbackStyle(originalOpendir);
	fs.opendirSync = wrapSync(originalOpendirSync);
	fsPromises.opendir = wrapPromise(originalOpendirPromise);

	return () => {
		fs.readdir = originalReaddir;
		fs.readdirSync = originalReaddirSync;
		fsPromises.readdir = originalReaddirPromise;
		fs.opendir = originalOpendir;
		fs.opendirSync = originalOpendirSync;
		fsPromises.opendir = originalOpendirPromise;
	};
};

before(() => {
	if (!fs.existsSync(fixtureDirectoryName)) {
		fs.mkdirSync(fixtureDirectoryName);
	}

	for (const element of fixture) {
		fs.writeFileSync(element, '');
		fs.writeFileSync(path.join(PROJECT_ROOT, fixtureDirectoryName, element), '');
	}
});

after(() => {
	for (const element of fixture) {
		fs.unlinkSync(element);
		fs.unlinkSync(path.join(PROJECT_ROOT, fixtureDirectoryName, element));
	}

	fs.rmdirSync(fixtureDirectoryName);
});

test('normalizeDirectoryPatternForFastGlob handles recursive directory patterns', () => {
	assert.strictEqual(normalizeDirectoryPatternForFastGlob('node_modules/'), '**/node_modules/**');
	assert.strictEqual(normalizeDirectoryPatternForFastGlob('build/'), '**/build/**');
	assert.strictEqual(normalizeDirectoryPatternForFastGlob('/dist/'), '/dist/**');
	assert.strictEqual(normalizeDirectoryPatternForFastGlob('src/cache/'), 'src/cache/**');
	assert.strictEqual(normalizeDirectoryPatternForFastGlob('packages/**/cache/'), 'packages/**/cache/**');
	assert.strictEqual(normalizeDirectoryPatternForFastGlob('keep.log'), 'keep.log');
	assert.strictEqual(normalizeDirectoryPatternForFastGlob('**/'), '**/**', '**/ should normalize to **/** not **/**/**');
	assert.strictEqual(normalizeDirectoryPatternForFastGlob('/'), '/**', '/ should normalize to /**');
	assert.strictEqual(normalizeDirectoryPatternForFastGlob(''), '', 'empty string should remain empty');
});

test('normalizeAbsolutePatternToRelative strips leading slash for anchored globs', () => {
	// Single-segment patterns are normalized (root-anchored globs)
	assert.strictEqual(normalizeAbsolutePatternToRelative('/**'), '**');
	assert.strictEqual(normalizeAbsolutePatternToRelative('/foo'), 'foo');
	assert.strictEqual(normalizeAbsolutePatternToRelative('/*.txt'), '*.txt');

	// Multi-segment patterns with glob in first segment are normalized
	assert.strictEqual(normalizeAbsolutePatternToRelative('/{src,dist}/**'), '{src,dist}/**');
	assert.strictEqual(normalizeAbsolutePatternToRelative('/@(src|dist)/**'), '@(src|dist)/**');
	assert.strictEqual(normalizeAbsolutePatternToRelative('/*/foo'), '*/foo');

	// Multi-segment patterns with non-glob first segment are real absolute paths - preserved
	assert.strictEqual(normalizeAbsolutePatternToRelative('/foo/**'), '/foo/**');
	assert.strictEqual(normalizeAbsolutePatternToRelative('/Users/foo/bar'), '/Users/foo/bar');
	assert.strictEqual(normalizeAbsolutePatternToRelative('/home/user/project/_*'), '/home/user/project/_*');

	// Non-absolute patterns are unchanged
	assert.strictEqual(normalizeAbsolutePatternToRelative('foo'), 'foo', 'relative patterns unchanged');
	assert.strictEqual(normalizeAbsolutePatternToRelative('**'), '**', 'globstar unchanged');
	assert.strictEqual(normalizeAbsolutePatternToRelative(''), '', 'empty string unchanged');
});

test('getStaticAbsolutePathPrefix returns leading static absolute segments', () => {
	assert.strictEqual(getStaticAbsolutePathPrefix('/tmp/project/**/*.js'), '/tmp/project/');
	assert.strictEqual(getStaticAbsolutePathPrefix('/tmp*/project/**/*.js'), undefined, 'glob in first segment');
	assert.strictEqual(getStaticAbsolutePathPrefix('relative/**/*.js'), undefined, 'relative pattern');
	assert.strictEqual(getStaticAbsolutePathPrefix('/tmp'), '/tmp/', 'single static segment');
	assert.strictEqual(getStaticAbsolutePathPrefix('/'), undefined, 'root only');
	assert.strictEqual(getStaticAbsolutePathPrefix('/./**/*.js'), '/', 'static segments resolving to root keep one separator');
	assert.strictEqual(getStaticAbsolutePathPrefix('/tmp/project'), '/tmp/project/', 'fully static path');
});

test('normalizeNegativePattern handles root-anchored and absolute filesystem patterns', () => {
	// Dynamic root-anchored: normalized to relative
	assert.strictEqual(normalizeNegativePattern('/**'), '**');
	assert.strictEqual(normalizeNegativePattern('/{src,dist}/**'), '{src,dist}/**');

	// Single-segment literal: treated as root-anchored (no real filesystem path has just one segment)
	assert.strictEqual(normalizeNegativePattern('/src'), 'src');

	// Multi-segment literal without matching positive prefix: strip to cwd-relative
	assert.strictEqual(normalizeNegativePattern('/src/**'), 'src/**');
	assert.strictEqual(normalizeNegativePattern('/tmp/project/_*', ['/Users/someone/']), 'tmp/project/_*');

	// Multi-segment literal with matching positive prefix: preserve as absolute
	assert.strictEqual(normalizeNegativePattern('/tmp/project/_*', ['/tmp/project/']), '/tmp/project/_*');

	// Mixed positive pattern styles should keep root-anchored literals cwd-relative.
	assert.strictEqual(normalizeNegativePattern('/tmp/project/_*', ['/tmp/project/'], true), 'tmp/project/_*');

	// A positive prefix the negation sits inside is the same place, so the negation stays absolute: a cwd-relative pattern would look for it under the cwd a second time and match nothing.
	assert.strictEqual(normalizeNegativePattern('/tmp/project/src/**', ['/tmp/project/']), '/tmp/project/src/**');
	assert.strictEqual(normalizeNegativePattern('/tmp/project/src/**', ['/tmp/project/src/']), '/tmp/project/src/**');
	assert.strictEqual(normalizeNegativePattern('/tmp/other/src/**', ['/tmp/project/']), 'tmp/other/src/**', 'an unrelated prefix stays cwd-relative');
	assert.strictEqual(normalizeNegativePattern('/tmp/project-other/**', ['/tmp/project/']), 'tmp/project-other/**', 'a sibling name is not a child prefix');
	assert.strictEqual(normalizeNegativePattern('/tmp/project/src/**', ['/']), '/tmp/project/src/**', 'the root is an ancestor of every absolute path');

	// Non-absolute: pass through unchanged
	assert.strictEqual(normalizeNegativePattern('foo/bar'), 'foo/bar');
	assert.strictEqual(normalizeNegativePattern('**'), '**');
});

test('glob', async () => {
	const result = await runGlobby('*.tmp');
	assert.deepStrictEqual(result.sort(), ['a.tmp', 'b.tmp', 'c.tmp', 'd.tmp', 'e.tmp']);
});

test('glob - multiple file paths', async () => {
	assert.deepStrictEqual(await runGlobby(['a.tmp', 'b.tmp']), ['a.tmp', 'b.tmp']);
});

test('glob - empty patterns', async () => {
	assert.deepStrictEqual(await runGlobby([]), []);
});

test('glob with multiple patterns', async () => {
	assert.deepStrictEqual(await runGlobby(['a.tmp', '*.tmp', '!{c,d,e}.tmp']), ['a.tmp', 'b.tmp']);
});

test('respect patterns order', async () => {
	assert.deepStrictEqual(await runGlobby(['!*.tmp', 'a.tmp']), ['a.tmp']);
});

// A pattern that appears twice is two patterns, and the second one is a second position: the order is part of what a list means. Dropping the repeat moved it to where it was first written, and a list that ended with a positive pattern could then answer as though it did not end with one at all.
test('a pattern repeated in the list is not dropped', async () => {
	const result = await runGlobby(['**/*', '*.tmp', '!**', '*.tmp']);
	assert.deepStrictEqual(result.sort(), ['a.tmp', 'b.tmp', 'c.tmp', 'd.tmp', 'e.tmp']);
});

test('the same pattern twice in a row is one search', async () => {
	assert.deepStrictEqual(await runGlobby(['*.tmp', '*.tmp']), ['a.tmp', 'b.tmp', 'c.tmp', 'd.tmp', 'e.tmp']);
});

test('negation-only patterns match all files in cwd except negated ones', async () => {
	// When using negation-only patterns in a scoped directory, it should match all files except the negated ones
	assert.deepStrictEqual(await runGlobby(['!a.tmp', '!b.tmp'], {cwd: fixtureDirectoryName}), ['c.tmp', 'd.tmp', 'e.tmp']);
});

test('single negation-only pattern in scoped directory', async () => {
	const result = await runGlobby('!a.tmp', {cwd: fixtureDirectoryName});
	assert.deepStrictEqual(result, ['b.tmp', 'c.tmp', 'd.tmp', 'e.tmp']);
});

test('negation-only with brace expansion in scoped directory', async () => {
	const result = await runGlobby('!{a,b}.tmp', {cwd: fixtureDirectoryName});
	assert.deepStrictEqual(result, ['c.tmp', 'd.tmp', 'e.tmp']);
});

test('negation pattern with absolute path is normalized to relative', async () => {
	// !/** should exclude everything (cross-platform consistent behavior). On Unix, /** is normally an absolute path from filesystem root. We normalize it to ** so it works the same on all platforms
	const result = await runGlobby('!/**', {cwd: fixtureDirectoryName});
	assert.deepStrictEqual(result, []);
});

test('negation with absolute filesystem paths (issue #275)', async () => {
	const temporaryCwd = temporaryDirectory();

	fs.writeFileSync(path.join(temporaryCwd, 'app.scss'), '', 'utf8');
	fs.writeFileSync(path.join(temporaryCwd, '_partial.scss'), '', 'utf8');
	fs.writeFileSync(path.join(temporaryCwd, 'b.scss'), '', 'utf8');

	try {
		// Single absolute negation
		const result = await runGlobby([
			`${temporaryCwd}/*.scss`,
			`!${temporaryCwd}/_*`,
		]);

		assert.deepStrictEqual(result.map(filePath => path.basename(filePath)).sort(), ['app.scss', 'b.scss']);

		// Multiple absolute negations
		const result2 = await runGlobby([
			`${temporaryCwd}/*.scss`,
			`!${temporaryCwd}/_*`,
			`!${temporaryCwd}/b*`,
		]);

		assert.deepStrictEqual(result2.map(filePath => path.basename(filePath)), ['app.scss']);
	} finally {
		fs.rmSync(temporaryCwd, {recursive: true, force: true});
	}
});

// An absolute negation names the same place as the absolute positive that came before it whenever one prefix sits inside the other, and making it cwd-relative then leaves a pattern that cannot match the absolute paths the glob returns.
test('absolute negation below the prefix of an absolute positive stays absolute', async () => {
	const temporaryCwd = temporaryDirectory();
	fs.mkdirSync(path.join(temporaryCwd, 'sub'), {recursive: true});
	fs.writeFileSync(path.join(temporaryCwd, 'a.js'), '', 'utf8');
	fs.writeFileSync(path.join(temporaryCwd, 'sub', 'b.js'), '', 'utf8');

	try {
		const result = await runGlobby([
			`${temporaryCwd}/**/*.js`,
			`!${temporaryCwd}/sub/**`,
		], {cwd: temporaryCwd});

		assert.deepStrictEqual(result.map(filePath => path.basename(filePath)), ['a.js']);

		// The other way round, and a single file rather than a directory.
		const singleFile = await runGlobby([
			`${temporaryCwd}/**/*.js`,
			`!${temporaryCwd}/a.js`,
		], {cwd: temporaryCwd});

		assert.deepStrictEqual(singleFile.map(filePath => path.basename(filePath)), ['b.js']);

		// The same, with the cwd at the prefix the positive is rooted at, where both readings of the negation name the same paths.
		const fromThePrefix = await runGlobby([
			`${temporaryCwd}/**/*.js`,
			`!${temporaryCwd}/sub/**`,
		], {cwd: temporaryCwd});

		assert.deepStrictEqual(fromThePrefix.map(filePath => path.basename(filePath)), ['a.js']);
	} finally {
		fs.rmSync(temporaryCwd, {recursive: true, force: true});
	}
});

// A leading `!` opens an extglob too, and `!(…)` is one: it names every file the rest of the pattern matches except those the group names. Read as a negation it moved the pattern into `ignore`, which then excluded a file named after the group and kept everything else, the other way around.
test('an extglob that opens with a negation sign is a pattern, not a negation', async () => {
	const temporaryCwd = temporaryDirectory();

	fs.mkdirSync(path.join(temporaryCwd, 'a'), {recursive: true});
	fs.writeFileSync(path.join(temporaryCwd, 'a.js'), '', 'utf8');
	fs.writeFileSync(path.join(temporaryCwd, 'b.js'), '', 'utf8');
	fs.writeFileSync(path.join(temporaryCwd, 'c.txt'), '', 'utf8');
	fs.writeFileSync(path.join(temporaryCwd, 'a', 'nested.js'), '', 'utf8');

	assert.deepStrictEqual(await runGlobby('!(a).js', {cwd: temporaryCwd}), ['b.js']);
	assert.deepStrictEqual(await runGlobby(['*.js', '!(a).js'], {cwd: temporaryCwd}), ['a.js', 'b.js']);
	assert.deepStrictEqual(await runGlobby('!(*.js)', {cwd: temporaryCwd}), ['c.txt']);
	assert.deepStrictEqual(await runGlobby('!()a.js', {cwd: temporaryCwd}), []);
});

test('negation-only root-anchored extglob excludes directories from cwd root', async () => {
	const temporaryCwd = temporaryDirectory();

	fs.mkdirSync(path.join(temporaryCwd, 'src'), {recursive: true});
	fs.mkdirSync(path.join(temporaryCwd, 'dist'), {recursive: true});
	fs.mkdirSync(path.join(temporaryCwd, 'other'), {recursive: true});

	fs.writeFileSync(path.join(temporaryCwd, 'src', 'a.js'), '', 'utf8');
	fs.writeFileSync(path.join(temporaryCwd, 'dist', 'b.js'), '', 'utf8');
	fs.writeFileSync(path.join(temporaryCwd, 'other', 'c.js'), '', 'utf8');

	try {
		const result = await runGlobby(['!/@(src|dist)/**'], {cwd: temporaryCwd});
		assert.deepStrictEqual(result, ['other/c.js']);
	} finally {
		fs.rmSync(temporaryCwd, {recursive: true, force: true});
	}
});

test('negation-only root-anchored literal excludes directories from cwd root', async () => {
	const temporaryCwd = temporaryDirectory();

	fs.mkdirSync(path.join(temporaryCwd, 'src'), {recursive: true});
	fs.mkdirSync(path.join(temporaryCwd, 'other'), {recursive: true});

	fs.writeFileSync(path.join(temporaryCwd, 'src', 'a.js'), '', 'utf8');
	fs.writeFileSync(path.join(temporaryCwd, 'other', 'c.js'), '', 'utf8');

	try {
		const result = await runGlobby(['!/src/**'], {cwd: temporaryCwd});
		assert.deepStrictEqual(result, ['other/c.js']);
	} finally {
		fs.rmSync(temporaryCwd, {recursive: true, force: true});
	}
});

test('root-anchored literal negation works with mixed relative and absolute positives', async () => {
	const temporaryCwd = temporaryDirectory();

	fs.mkdirSync(path.join(temporaryCwd, 'src'), {recursive: true});
	fs.mkdirSync(path.join(temporaryCwd, 'other'), {recursive: true});

	fs.writeFileSync(path.join(temporaryCwd, 'src', 'a.js'), '', 'utf8');
	fs.writeFileSync(path.join(temporaryCwd, 'other', 'c.js'), '', 'utf8');

	try {
		const result = await runGlobby([
			'src/**/*.js',
			`${temporaryCwd}/other/**/*.js`,
			'!/src/**',
		], {cwd: temporaryCwd});

		assert.deepStrictEqual(result.map(filePath => path.basename(filePath)).sort(), ['c.js']);
	} finally {
		fs.rmSync(temporaryCwd, {recursive: true, force: true});
	}
});

test('root-anchored literal negation stays cwd-relative when absolute positive has unknown prefix', async () => {
	const temporaryCwd = temporaryDirectory();

	fs.mkdirSync(path.join(temporaryCwd, 'src'), {recursive: true});
	fs.writeFileSync(path.join(temporaryCwd, 'src', 'a.js'), '', 'utf8');

	try {
		const result = await runGlobby([
			'src/**/*.js',
			'/tmp*/nomatch/**/*.js',
			'!/src/**',
		], {cwd: temporaryCwd});

		assert.deepStrictEqual(result, []);
	} finally {
		fs.rmSync(temporaryCwd, {recursive: true, force: true});
	}
});

// An empty negation excludes nothing, including a root-anchored `/` once it has been made relative. A negation that names the current directory instead excludes it and its contents like any other directory.
//
// A name that merely starts with dots is not one of the steps out of the directory: `...` is a name like any other, and a negation of it names that directory and its contents.
test('an empty root negation excludes nothing, and a directory negation excludes its contents', async () => {
	const directory = temporaryDirectory();
	fs.writeFileSync(path.join(directory, 'a.js'), '');
	fs.mkdirSync(path.join(directory, 'dir'));
	fs.writeFileSync(path.join(directory, 'dir', 'b.js'), '');
	fs.mkdirSync(path.join(directory, '...'));
	fs.writeFileSync(path.join(directory, '...', 'inside.js'), '');

	const everything = ['.../inside.js', 'a.js', 'dir/b.js'];
	for (const negation of ['!/', '!//', '!///']) {
		// eslint-disable-next-line no-await-in-loop
		const result = await runGlobby(['**/*', negation], {cwd: directory, dot: true});
		assert.deepStrictEqual(result.toSorted(), everything, negation);
	}

	for (const negation of ['!/./', '!/.', '!.', '!./', '!a/..', '!..']) {
		// eslint-disable-next-line no-await-in-loop
		assert.deepStrictEqual(await runGlobby(['**/*', negation], {cwd: directory, dot: true}), [], negation);
	}

	for (const negation of ['!...', '!.../']) {
		// eslint-disable-next-line no-await-in-loop
		const result = await runGlobby(['**/*', negation], {cwd: directory, dot: true});
		assert.deepStrictEqual(result.toSorted(), ['a.js', 'dir/b.js'], negation);
	}
});

test('negations exclude explicitly matched current and parent directories', async t => {
	const directory = temporaryDirectory();
	t.after(() => {
		fs.rmSync(directory, {recursive: true, force: true});
	});
	const cwd = path.join(directory, 'child');
	fs.mkdirSync(path.join(cwd, 'nested'), {recursive: true});
	fs.writeFileSync(path.join(cwd, 'nested', 'file.js'), '');
	fs.writeFileSync(path.join(directory, 'parent.js'), '');

	for (const target of ['.', '..']) {
		for (const expandDirectories of [false, true]) {
			for (const resultOptions of [{onlyFiles: false}, {onlyDirectories: true}, {onlyDirectories: true, objectMode: true}, {onlyDirectories: true, stats: true, markDirectories: true}]) {
				const options = {cwd, expandDirectories, ...resultOptions};
				// eslint-disable-next-line no-await-in-loop
				assert.deepStrictEqual(await runGlobby([target, `!${target}`], options), [], JSON.stringify({target, ...options}));
			}
		}
	}

	assert.deepStrictEqual(await runGlobby(['..', '!.'], {cwd}), ['../parent.js']);
	assert.deepStrictEqual(await runGlobby(['./**/*', '!..'], {cwd}), []);
});

test('negations keep parent steps after wildcards as glob syntax', async t => {
	const cwd = temporaryDirectory();
	t.after(() => {
		fs.rmSync(cwd, {recursive: true, force: true});
	});
	fs.writeFileSync(path.join(cwd, 'keep.js'), '');

	for (const negation of ['!*/..', '!**/..', '!*/../..']) {
		// eslint-disable-next-line no-await-in-loop
		assert.deepStrictEqual(await runGlobby(['**/*.js', negation], {cwd}), ['keep.js']);
	}
});

test('root-anchored literal negation does not depend on later absolute positive patterns', async () => {
	const temporaryCwd = temporaryDirectory();
	const rootSegment = temporaryCwd.split('/').find(Boolean);
	const rootAnchoredPattern = `!/${rootSegment}/**`;

	fs.mkdirSync(path.join(temporaryCwd, 'other'), {recursive: true});
	fs.writeFileSync(path.join(temporaryCwd, 'z.js'), '', 'utf8');
	fs.writeFileSync(path.join(temporaryCwd, 'other', 'c.js'), '', 'utf8');

	try {
		const result = await runGlobbyResolved([
			'**/*.js',
			rootAnchoredPattern,
			`${temporaryCwd}/other/**/*.js`,
		], {cwd: temporaryCwd});

		assert.ok(result.map(filePath => path.basename(filePath)).includes('z.js'));
	} finally {
		fs.rmSync(temporaryCwd, {recursive: true, force: true});
	}
});

test('root-anchored literal negation stays cwd-relative with ancestor absolute positive', async t => {
	if (path.sep === '\\') {
		t.skip('Windows path semantics');
		return;
	}

	const temporaryCwd = temporaryDirectory();
	const rootSegment = temporaryCwd.split('/').find(Boolean);
	const rootAnchoredPattern = `!/${rootSegment}/**`;

	fs.mkdirSync(path.join(temporaryCwd, 'src'), {recursive: true});
	fs.mkdirSync(path.join(temporaryCwd, 'other'), {recursive: true});
	fs.writeFileSync(path.join(temporaryCwd, 'src', 'a.js'), '', 'utf8');
	fs.writeFileSync(path.join(temporaryCwd, 'other', 'c.js'), '', 'utf8');

	try {
		const result = await runGlobby([
			'src/**/*.js',
			`${temporaryCwd}/other/**/*.js`,
			rootAnchoredPattern,
		], {cwd: temporaryCwd});

		assert.deepStrictEqual(result.map(filePath => path.basename(filePath)).sort(), ['a.js', 'c.js']);
	} finally {
		fs.rmSync(temporaryCwd, {recursive: true, force: true});
	}
});

test('root-anchored literal negation stays cwd-relative with mixed absolute and relative positives', async t => {
	if (path.sep === '\\') {
		t.skip('Windows path semantics');
		return;
	}

	const temporaryCwd = temporaryDirectory();
	fs.mkdirSync(path.join(temporaryCwd, 'tmp', 'project'), {recursive: true});
	fs.writeFileSync(path.join(temporaryCwd, 'tmp', 'project', '_partial.js'), '', 'utf8');
	fs.writeFileSync(path.join(temporaryCwd, 'tmp', 'project', 'app.js'), '', 'utf8');

	try {
		const result = await runGlobby([
			'tmp/project/**/*.js',
			`${temporaryCwd}/**/*.nomatch`,
			'!/tmp/project/_*',
		], {cwd: temporaryCwd});

		assert.deepStrictEqual(result, ['tmp/project/app.js']);
	} finally {
		fs.rmSync(temporaryCwd, {recursive: true, force: true});
	}
});

test('root-anchored literal negation stays cwd-relative when absolute positive shares exact prefix', async t => {
	if (path.sep === '\\') {
		t.skip('Windows path semantics');
		return;
	}

	const temporaryCwd = temporaryDirectory();
	fs.mkdirSync(path.join(temporaryCwd, 'tmp', 'project'), {recursive: true});
	fs.writeFileSync(path.join(temporaryCwd, 'tmp', 'project', '_partial.js'), '', 'utf8');
	fs.writeFileSync(path.join(temporaryCwd, 'tmp', 'project', 'app.js'), '', 'utf8');

	try {
		const result = await runGlobby([
			'tmp/project/**/*.js',
			'/tmp/project/**/*.nomatch',
			'!/tmp/project/_*',
		], {cwd: temporaryCwd});

		assert.deepStrictEqual(result, ['tmp/project/app.js']);
	} finally {
		fs.rmSync(temporaryCwd, {recursive: true, force: true});
	}
});

test('expandNegationOnlyPatterns: false returns empty array for negation-only patterns', async () => {
	const result = await runGlobby(['!a.tmp', '!b.tmp'], {cwd: fixtureDirectoryName, expandNegationOnlyPatterns: false});
	assert.deepStrictEqual(result, []);
});

test('expandNegationOnlyPatterns: false with single negation pattern returns empty array', async () => {
	const result = await runGlobby('!a.tmp', {cwd: fixtureDirectoryName, expandNegationOnlyPatterns: false});
	assert.deepStrictEqual(result, []);
});

test('expandNegationOnlyPatterns: false does not affect mixed patterns', async () => {
	// When there are positive patterns, negation-only expansion is not triggered
	const result = await runGlobby(['*.tmp', '!a.tmp', '!b.tmp'], {cwd: fixtureDirectoryName, expandNegationOnlyPatterns: false});
	assert.deepStrictEqual(result, ['c.tmp', 'd.tmp', 'e.tmp']);
});

test('expandNegationOnlyPatterns: true (default) works with negation-only patterns', async () => {
	const result = await runGlobby(['!a.tmp', '!b.tmp'], {cwd: fixtureDirectoryName, expandNegationOnlyPatterns: true});
	assert.deepStrictEqual(result, ['c.tmp', 'd.tmp', 'e.tmp']);
});

test('glob - stream async iterator support', async () => {
	const results = await Array.fromAsync(globbyStream('*.tmp'));

	assert.deepStrictEqual(results, ['a.tmp', 'b.tmp', 'c.tmp', 'd.tmp', 'e.tmp']);
});

/// test('glob - duplicated patterns', async t => {
// 	const result1 = await runGlobby([`./${fixtureDirectoryName}/**`, `./${fixtureDirectoryName}`]); assert.deepStrictEqual(result1, ['./tmp/a.tmp', './tmp/b.tmp', './tmp/c.tmp', './tmp/d.tmp', './tmp/e.tmp']); const result2 = await runGlobby([`./${fixtureDirectoryName}`, `./${fixtureDirectoryName}/**`]); assert.deepStrictEqual(result2, ['tmp/a.tmp', 'tmp/b.tmp', 'tmp/c.tmp', 'tmp/d.tmp', 'tmp/e.tmp']); });

test('cwd option', async t => {
	// eslint-disable-next-line node-test/no-process-chdir-in-test -- Verify that an explicit cwd takes precedence over the process cwd.
	process.chdir(fixtureDirectoryName);
	t.after(() => {
		process.chdir(originalCwd);
	});
	assert.deepStrictEqual(await runGlobby('*.tmp', {cwd: originalCwd}), ['a.tmp', 'b.tmp', 'c.tmp', 'd.tmp', 'e.tmp']);
	assert.deepStrictEqual(await runGlobby(['a.tmp', '*.tmp', '!{c,d,e}.tmp'], {cwd: originalCwd}), ['a.tmp', 'b.tmp']);
});

test('don\'t mutate the options object', async () => {
	await runGlobby(['*.tmp', '!b.tmp'], Object.freeze({ignore: Object.freeze([])}));
});

test('expose isDynamicPattern', () => {
	assert.ok(isDynamicPattern('**'));
	assert.ok(isDynamicPattern(['**', 'path1', 'path2']));
	assert.ok(!isDynamicPattern(['path1', 'path2']));

	for (const cwdDirectory of getPathValues(originalCwd)) {
		assert.ok(isDynamicPattern('**', {cwd: cwdDirectory}));
	}
});

test('expandDirectories option', async () => {
	assert.deepStrictEqual(await runGlobby(fixtureDirectoryName), ['tmp/a.tmp', 'tmp/b.tmp', 'tmp/c.tmp', 'tmp/d.tmp', 'tmp/e.tmp']);
	for (const fixtureCwd of getPathValues(fixtureDirectoryName)) {
		// eslint-disable-next-line no-await-in-loop
		assert.deepStrictEqual(await runGlobby('**', {cwd: fixtureCwd}), ['a.tmp', 'b.tmp', 'c.tmp', 'd.tmp', 'e.tmp']);
	}

	assert.deepStrictEqual(await runGlobby(fixtureDirectoryName, {expandDirectories: ['a*', 'b*']}), ['tmp/a.tmp', 'tmp/b.tmp']);
	assert.deepStrictEqual(await runGlobby(fixtureDirectoryName, {
		expandDirectories: {
			files: ['a', 'b'],
			extensions: ['tmp'],
		},
	}), ['tmp/a.tmp', 'tmp/b.tmp']);
	assert.deepStrictEqual(await runGlobby(fixtureDirectoryName, {
		expandDirectories: {
			files: ['a', 'b'],
			extensions: ['tmp'],
		},
		ignore: ['**/b.tmp'],
	}), ['tmp/a.tmp']);
	assert.deepStrictEqual(await runGlobby(fixtureDirectoryName, {
		expandDirectories: {
			extensions: ['tmp'],
		},
	}), ['tmp/a.tmp', 'tmp/b.tmp', 'tmp/c.tmp', 'tmp/d.tmp', 'tmp/e.tmp']);
});

// A pattern that steps out of the directory the search starts from is one globby expands, so `../src` finds the files in the sibling. A `..` anywhere else is a name the pattern spells out, and resolving it while checking whether the pattern names a directory decided about a path the pattern never names: `**/../src` resolved to `src`, a directory, so it was expanded to `src/**` and returned a file the pattern cannot reach.
test('a .. after a wildcard is not a directory', async () => {
	const directory = temporaryDirectory();
	const child = path.join(directory, 'child');
	fs.mkdirSync(path.join(directory, 'src'), {recursive: true});
	fs.mkdirSync(child, {recursive: true});
	fs.writeFileSync(path.join(directory, 'src', 'top.js'), '');

	assert.deepStrictEqual(await runGlobby('../src', {cwd: child}), ['../src/top.js']);
	assert.deepStrictEqual(await runGlobby('**/../src', {cwd: directory}), []);
	// A static name before the `..` is resolved by text, the way the search resolves `a/../src/**`.
	assert.deepStrictEqual(await runGlobby('a/../src', {cwd: directory}), ['src/top.js']);
	assert.deepStrictEqual(await runGlobby('**/../src', {cwd: directory, expandDirectories: false}), []);

	// Windows resolves a `..` by text before it asks the file system, which a custom fs that does the same stands in for here, and the answer is the same.
	const resolvingFs = {
		...fs,
		stat: (filePath, ...arguments_) => fs.stat(path.resolve(filePath), ...arguments_), // eslint-disable-line n/prefer-promises/fs
		statSync: (filePath, ...arguments_) => fs.statSync(path.resolve(filePath), ...arguments_),
		promises: {...fs.promises, stat: (filePath, ...arguments_) => fs.promises.stat(path.resolve(filePath), ...arguments_)},
	};
	assert.deepStrictEqual(await runGlobby('**/../src', {cwd: directory, fs: resolvingFs}), []);
});

// A static path with a `..` in the middle names the directory it reaches when the `..` is resolved by text.
test('a static path that steps out of a directory that is there is expanded', async () => {
	const directory = temporaryDirectory();
	fs.mkdirSync(path.join(directory, 'project', 'src'), {recursive: true});
	fs.mkdirSync(path.join(directory, 'sibling'), {recursive: true});
	fs.writeFileSync(path.join(directory, 'sibling', 's.js'), '');
	const cwd = path.join(directory, 'project');

	assert.deepStrictEqual(await runGlobby('src/../../sibling', {cwd}), ['../sibling/s.js']);
	assert.deepStrictEqual(await runGlobby('../project/../sibling', {cwd}), ['../sibling/s.js']);

	// An absolute path and an empty segment before the `..` are no wildcards.
	const absolute = await runGlobby(`${slash(cwd)}/../sibling/*.js`, {cwd});
	assert.deepStrictEqual(absolute, [`${slash(directory)}/sibling/s.js`]);
	assert.deepStrictEqual(await runGlobby(`${slash(cwd)}/missing/../../sibling`, {cwd}), [`${slash(directory)}/sibling/s.js`]);
	assert.deepStrictEqual(await runGlobby('src//../../sibling', {cwd}), ['../sibling/s.js']);
	assert.deepStrictEqual(await runGlobby('**/*', {cwd: directory, ignore: [`${slash(cwd)}/../sibling`]}), []);
});

// Dot-prefixed names can name both a file and a directory. Only the default expansion adds the directory contents.
test('globstar pattern with a dotted hidden name can match both a file and directory contents', async () => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'a'), {recursive: true});
	fs.writeFileSync(path.join(cwd, 'a', '.config.json'), '');
	fs.mkdirSync(path.join(cwd, '.config.json'), {recursive: true});
	fs.writeFileSync(path.join(cwd, '.config.json', 'inside.js'), '');

	const options = {cwd, dot: true};
	const files = await runGlobby('**/.config.json', options);
	assert.deepStrictEqual(files.sort(), ['.config.json/inside.js', 'a/.config.json']);
	assert.deepStrictEqual(await runGlobby('**/.config.json', {...options, expandDirectories: false}), ['a/.config.json']);
});

test('fs option preserves context during directory expansion', async () => {
	const fsImplementation = createContextAwareFs();
	const result = await runGlobby(fixtureDirectoryName, {fs: fsImplementation});
	assert.deepStrictEqual(result, ['tmp/a.tmp', 'tmp/b.tmp', 'tmp/c.tmp', 'tmp/d.tmp', 'tmp/e.tmp']);
});

test('expandDirectories:true and onlyFiles:true option', async () => {
	assert.deepStrictEqual(await runGlobby(fixtureDirectoryName, {onlyFiles: true}), ['tmp/a.tmp', 'tmp/b.tmp', 'tmp/c.tmp', 'tmp/d.tmp', 'tmp/e.tmp']);
});

// `tmp/**` names what is below `tmp` and not `tmp` itself (https://github.com/mrmlnc/fast-glob/issues/47), so the directory that was expanded is searched for as well. It is a result of its own once `onlyFiles` is off, which is what `expandDirectories` promises.
// `followSymbolicLinks: false` keeps the search out of a symbolic link. The expansion asks whether a pattern names a directory with `stat`, which follows the link, so the pattern was widened to the contents of a directory the search is told not to walk into, while the same link reached through a globstar was left alone.
test('expandDirectories does not widen a symbolic link the search does not follow', async () => {
	const directory = temporaryDirectory();
	fs.mkdirSync(path.join(directory, 'real'));
	fs.writeFileSync(path.join(directory, 'real', 'keep.js'), '');
	fs.symlinkSync(path.join(directory, 'real'), path.join(directory, 'link'), 'dir');

	const options = {cwd: directory, followSymbolicLinks: false};
	assert.deepStrictEqual(await runGlobby('link', options), []);
	assert.deepStrictEqual(await runGlobby('link', {...options, onlyFiles: false}), ['link']);
	assert.deepStrictEqual(await runGlobby('link', {...options, expandDirectories: false, onlyFiles: false}), ['link']);
	assert.deepStrictEqual(await runGlobby('link', {...options, expandDirectories: {extensions: ['js']}}), []);
	assert.deepStrictEqual(await runGlobby('link/', {...options, onlyFiles: false}), ['link']);
	assert.deepStrictEqual(await runGlobby('**/link', options), []);

	// Following them still reads what is inside.
	assert.deepStrictEqual(await runGlobby('link', {cwd: directory, onlyFiles: false}), ['link', 'link/keep.js']);
});

test('expandDirectories:true and onlyFiles:false option', async () => {
	const expected = ['tmp', ...fixture.map(name => `tmp/${name}`)];
	assert.deepStrictEqual(await runGlobby(fixtureDirectoryName, {onlyFiles: false}), expected);
	assert.deepStrictEqual(await runGlobby(`${fixtureDirectoryName}/`, {onlyFiles: false}), expected);
	assert.deepStrictEqual(await runGlobby(fixtureDirectoryName, {onlyFiles: false, markDirectories: true}), ['tmp/', ...expected.slice(1)]);
	assert.deepStrictEqual(await runGlobby(fixtureDirectoryName, {onlyDirectories: true}), ['tmp']);
	assert.deepStrictEqual(await runGlobby(fixtureDirectoryName, {onlyFiles: false, absolute: true}), expected.map(name => path.join(PROJECT_ROOT, name)));

	// A directory named through a globstar is expanded the same way.
	const directory = temporaryDirectory();
	fs.mkdirSync(path.join(directory, 'nested/deep'), {recursive: true});
	fs.writeFileSync(path.join(directory, 'nested/deep/file.txt'), '');
	assert.deepStrictEqual(await runGlobby('**/deep', {cwd: directory, onlyFiles: false}), ['nested/deep', 'nested/deep/file.txt']);
});

test('expandDirectories and ignores option', async () => {
	assert.deepStrictEqual(await runGlobby('tmp', {
		ignore: ['tmp'],
	}), []);

	// Turning off directory expansion leaves a bare exclusion for the directory itself. An explicit glob still excludes its contents.
	assert.deepStrictEqual(await runGlobby('tmp/**', {
		expandDirectories: false,
		ignore: ['tmp/**'],
	}), []);
});

// Two spellings of one path are one result: `b/` and `b`, or `b/./top.js` and `b/top.js`, name the same thing, and handing back both is not what merging several searches into one list means.
test('a path spelled two ways is one result', async () => {
	const temporaryCwd = temporaryDirectory();
	fs.mkdirSync(path.join(temporaryCwd, 'b'));
	fs.writeFileSync(path.join(temporaryCwd, 'b', 'top.js'), '');

	for (const patterns of [['b/', 'b'], ['b', 'b/'], ['b/./top.js', 'b/top.js'], ['b/top.js', 'b/./top.js'], ['b//top.js', 'b/top.js']]) {
		// eslint-disable-next-line no-await-in-loop
		const result = await runGlobby(patterns, {cwd: temporaryCwd, onlyFiles: false, expandDirectories: false});
		// The path comes back normalized, so the same one reads the same way however the patterns were ordered.
		assert.deepStrictEqual(result, [patterns[0].endsWith('top.js') ? 'b/top.js' : 'b']);
	}
});

test('an absolute result includes the repository root when directory expansion is disabled', async t => {
	const repository = createTemporaryGitRepository();
	t.after(() => {
		fs.rmSync(repository, {recursive: true, force: true});
	});
	fs.writeFileSync(path.join(repository, '.gitignore'), '**/\n');
	const result = await runGlobby('.', {
		absolute: true,
		cwd: repository,
		expandDirectories: false,
		gitignore: true,
		onlyFiles: false,
	});

	assert.deepStrictEqual(result, [slash(repository)]);
});

test('relative paths and ignores option', {skip: 'Known failure: an `ignore` pattern of `tmp` does not match a result reported as `../tmp/…`'}, async () => {
	// eslint-disable-next-line node-test/no-process-chdir-in-test -- Reproduce the relative path lookup from the fixture directory.
	process.chdir(fixtureDirectoryName);
	try {
		for (const temporaryCwd of getPathValues(process.cwd())) {
			// eslint-disable-next-line no-await-in-loop
			assert.deepStrictEqual(await runGlobby('../tmp', {
				cwd: temporaryCwd,
				ignore: ['tmp'],
			}), []);
		}
	} finally {
		// eslint-disable-next-line node-test/no-process-chdir-in-test -- Restore the original process cwd after the relative path lookup.
		process.chdir(originalCwd);
	}
});

test('parent directory patterns with ** ignore patterns (issue #90)', async () => {
	// Create a test directory structure: parent/child/node_modules
	const temporaryParent = temporaryDirectory();
	const temporaryChild = path.join(temporaryParent, 'child');
	const nodeModulesDir = path.join(temporaryParent, 'node_modules', 'foo');

	fs.mkdirSync(nodeModulesDir, {recursive: true});
	fs.mkdirSync(temporaryChild, {recursive: true});

	const testFile = path.join(temporaryParent, 'test.js');
	const nodeModulesFile = path.join(nodeModulesDir, 'index.js');
	const childFile = path.join(temporaryChild, 'child.js');

	fs.writeFileSync(testFile, '', 'utf8');
	fs.writeFileSync(nodeModulesFile, '', 'utf8');
	fs.writeFileSync(childFile, '', 'utf8');

	try {
		// Test with ignore option
		const result1 = await runGlobby(['..'], {
			cwd: temporaryChild,
			ignore: ['**/node_modules/**'],
		});
		assert.ok(result1.every(p => !p.includes('node_modules')), 'ignore option should exclude node_modules');

		// Test with negation pattern
		const result2 = await runGlobby(['..', '!**/node_modules/**'], {
			cwd: temporaryChild,
		});
		assert.ok(result2.every(p => !p.includes('node_modules')), 'negation pattern should exclude node_modules');

		// Both should include the non-node_modules files
		assert.ok(result1.some(p => p.endsWith('test.js')), 'should include test.js');
		assert.ok(result1.some(p => p.endsWith('child.js')), 'should include child.js');
	} finally {
		fs.rmSync(temporaryParent, {recursive: true, force: true});
	}
});

test('parent directory patterns - multiple levels (../../)', async () => {
	const temporaryGrandparent = temporaryDirectory();
	const temporaryParent = path.join(temporaryGrandparent, 'parent');
	const temporaryChild = path.join(temporaryParent, 'child');
	const distDir = path.join(temporaryGrandparent, 'dist');

	fs.mkdirSync(distDir, {recursive: true});
	fs.mkdirSync(temporaryChild, {recursive: true});

	const rootFile = path.join(temporaryGrandparent, 'root.js');
	const distFile = path.join(distDir, 'bundle.js');

	fs.writeFileSync(rootFile, '', 'utf8');
	fs.writeFileSync(distFile, '', 'utf8');

	try {
		const result = await runGlobby(['../..'], {
			cwd: temporaryChild,
			ignore: ['**/dist/**'],
		});

		assert.ok(result.every(p => !p.includes('dist')), 'should exclude dist directory');
		assert.ok(result.some(p => p.endsWith('root.js')), 'should include root.js');
	} finally {
		fs.rmSync(temporaryGrandparent, {recursive: true, force: true});
	}
});

test('parent directory patterns - already prefixed ignore patterns', async () => {
	const temporaryParent = temporaryDirectory();
	const temporaryChild = path.join(temporaryParent, 'child');
	const buildDir = path.join(temporaryParent, 'build');

	fs.mkdirSync(buildDir, {recursive: true});
	fs.mkdirSync(temporaryChild, {recursive: true});

	const buildFile = path.join(buildDir, 'output.js');
	const testFile = path.join(temporaryParent, 'test.js');

	fs.writeFileSync(buildFile, '', 'utf8');
	fs.writeFileSync(testFile, '', 'utf8');

	try {
		const result = await runGlobby(['..'], {
			cwd: temporaryChild,
			ignore: ['../**/build/**'],
		});

		assert.ok(result.every(p => !p.includes('build')), 'should exclude build with pre-prefixed ignore');
		assert.ok(result.some(p => p.endsWith('test.js')), 'should include test.js');
	} finally {
		fs.rmSync(temporaryParent, {recursive: true, force: true});
	}
});

test('parent directory patterns - multiple ignore patterns', async () => {
	const temporaryParent = temporaryDirectory();
	const temporaryChild = path.join(temporaryParent, 'child');
	const nodeModulesDir = path.join(temporaryParent, 'node_modules');
	const distDir = path.join(temporaryParent, 'dist');
	const buildDir = path.join(temporaryParent, 'build');

	fs.mkdirSync(nodeModulesDir, {recursive: true});
	fs.mkdirSync(distDir, {recursive: true});
	fs.mkdirSync(buildDir, {recursive: true});
	fs.mkdirSync(temporaryChild, {recursive: true});

	const nodeModulesFile = path.join(nodeModulesDir, 'pkg.js');
	const distFile = path.join(distDir, 'bundle.js');
	const buildFile = path.join(buildDir, 'output.js');
	const sourceFile = path.join(temporaryParent, 'source.js');

	fs.writeFileSync(nodeModulesFile, '', 'utf8');
	fs.writeFileSync(distFile, '', 'utf8');
	fs.writeFileSync(buildFile, '', 'utf8');
	fs.writeFileSync(sourceFile, '', 'utf8');

	try {
		const result = await runGlobby(['..'], {
			cwd: temporaryChild,
			ignore: ['**/node_modules/**', '**/dist/**', '**/build/**'],
		});

		assert.ok(result.every(p => !p.includes('node_modules')), 'should exclude node_modules');
		assert.ok(result.every(p => !p.includes('dist')), 'should exclude dist');
		assert.ok(result.every(p => !p.includes('build')), 'should exclude build');
		assert.ok(result.some(p => p.endsWith('source.js')), 'should include source.js');
	} finally {
		fs.rmSync(temporaryParent, {recursive: true, force: true});
	}
});

test('parent directory patterns - mixed patterns should not adjust', async () => {
	const temporaryParent = temporaryDirectory();
	const temporaryChild = path.join(temporaryParent, 'child');
	const nodeModulesDir = path.join(temporaryParent, 'node_modules');
	const srcDir = path.join(temporaryChild, 'src');

	fs.mkdirSync(nodeModulesDir, {recursive: true});
	fs.mkdirSync(srcDir, {recursive: true});

	const nodeModulesFile = path.join(nodeModulesDir, 'pkg.js');
	const srcFile = path.join(srcDir, 'index.js');

	fs.writeFileSync(nodeModulesFile, '', 'utf8');
	fs.writeFileSync(srcFile, '', 'utf8');

	try {
		const result = await runGlobbyResolved(['..', 'src'], {
			cwd: temporaryChild,
			ignore: ['**/node_modules/**'],
		});

		assert.ok(result.some(p => p.includes('node_modules')), 'should include node_modules when patterns have mixed bases');
		assert.ok(result.some(p => p.includes('src')), 'should include src files');
	} finally {
		fs.rmSync(temporaryParent, {recursive: true, force: true});
	}
});

test('parent directory patterns - with same prefix patterns', async () => {
	const temporaryGrandparent = temporaryDirectory();
	const temporaryParent = path.join(temporaryGrandparent, 'parent');
	const temporaryChild = path.join(temporaryParent, 'child');
	const nodeModulesDir = path.join(temporaryGrandparent, 'node_modules');
	const libDir = path.join(temporaryGrandparent, 'lib');

	fs.mkdirSync(nodeModulesDir, {recursive: true});
	fs.mkdirSync(libDir, {recursive: true});
	fs.mkdirSync(temporaryChild, {recursive: true});

	const nodeModulesFile = path.join(nodeModulesDir, 'pkg.js');
	const libFile = path.join(libDir, 'helper.js');
	const rootFile = path.join(temporaryGrandparent, 'index.js');

	fs.writeFileSync(nodeModulesFile, '', 'utf8');
	fs.writeFileSync(libFile, '', 'utf8');
	fs.writeFileSync(rootFile, '', 'utf8');

	try {
		const result = await runGlobby(['../../lib/**', '../../*.js'], {
			cwd: temporaryChild,
			ignore: ['**/node_modules/**'],
		});

		assert.ok(result.every(p => !p.includes('node_modules')), 'should exclude node_modules with same prefix');
		assert.ok(result.some(p => p.endsWith('helper.js')), 'should include lib files');
		assert.ok(result.some(p => p.endsWith('index.js')), 'should include root js files');
	} finally {
		fs.rmSync(temporaryGrandparent, {recursive: true, force: true});
	}
});

test('gitignore option defaults to false - async', async () => {
	const actual = await runGlobby('*', {onlyFiles: false});
	assert.ok(actual.includes('node_modules'));
});

test('respects gitignore option true', async () => {
	const actual = await runGlobby('*', {gitignore: true, onlyFiles: false});
	assert.ok(!actual.includes('node_modules'));
});

test('respects gitignore option false', async () => {
	const actual = await runGlobby('*', {gitignore: false, onlyFiles: false});
	assert.ok(actual.includes('node_modules'));
});

// A value that is true only by truthiness has to be read the same way everywhere, or it reads the nested ignore files but not the ones above the cwd, which keeps a rule of the parent half applied.
test('reads the ignore files above the cwd for a truthy gitignore value that is not true', async () => {
	const repository = temporaryDirectory();
	fs.mkdirSync(path.join(repository, '.git'), {recursive: true});
	fs.mkdirSync(path.join(repository, 'sub/gen'), {recursive: true});
	fs.writeFileSync(path.join(repository, '.gitignore'), 'gen/\n');
	fs.writeFileSync(path.join(repository, 'sub/keep.js'), '');
	fs.writeFileSync(path.join(repository, 'sub/gen/out.js'), '');

	const options = {cwd: path.join(repository, 'sub'), gitignore: 1};
	assert.deepStrictEqual(await globby('**/*', options), ['keep.js']);
	assert.deepStrictEqual(globbySync('**/*', options), ['keep.js']);
	assert.deepStrictEqual(await globbyStream('**/*', options).toArray(), ['keep.js']);
});

test('gitignore option with stats option', async () => {
	const result = await runGlobby('*', {gitignore: true, stats: true});
	const actual = result.map(x => x.path);
	assert.ok(!actual.includes('node_modules'));
});

test('gitignore option with absolute option', async () => {
	const result = await runGlobby('*', {gitignore: true, absolute: true});
	assert.ok(!result.includes('node_modules'));
});

test('gitignore option with absolute option does not over-ignore a checkout under an anchored ancestor', async () => {
	// An anchored pattern like `/foo` is repo-root-relative, so git only ignores `<repo>/foo`. With `absolute: true` the pattern must not be matched against the absolute candidate paths, otherwise a checkout that itself lives under a matching `/foo/…` directory is pruned entirely. Anchor the pattern to the checkout's own leading path segment to recreate that: only `<repo>/<segment>` should be ignored, never everything.
	const repository = createTemporaryGitRepository();
	const segment = path.resolve(repository).split(path.sep).find(Boolean);

	fs.writeFileSync(path.join(repository, '.gitignore'), `/${segment}\n`, 'utf8');
	fs.writeFileSync(path.join(repository, 'a.md'), '', 'utf8');
	fs.writeFileSync(path.join(repository, 'b.md'), '', 'utf8');
	fs.mkdirSync(path.join(repository, segment));
	fs.writeFileSync(path.join(repository, segment, 'ignored.md'), '', 'utf8');

	const result = await runGlobby('**/*.md', {
		cwd: repository,
		absolute: true,
		dot: true,
		gitignore: true,
	});

	assert.deepStrictEqual(
		result.map(file => path.relative(repository, file)).sort(),
		['a.md', 'b.md'],
	);
});

// The prune built from a rule that names no path of its own is anchored with `**/`, so it matches a name at any depth. A search that starts from the filesystem root hands fast-glob absolute paths, and the rules those prunes came from are anchored in the cwd and say nothing about a path above it, so the prune skipped a directory the filter would have kept.
test('gitignore option does not over-ignore above the cwd when the pattern is absolute', async () => {
	const repository = createTemporaryGitRepository();
	const outside = temporaryDirectory();
	fs.mkdirSync(path.join(outside, 'dist'), {recursive: true});
	fs.writeFileSync(path.join(repository, '.gitignore'), 'dist\n', 'utf8');
	fs.writeFileSync(path.join(outside, 'dist', 'z.js'), '', 'utf8');
	fs.writeFileSync(path.join(outside, 'keep.js'), '', 'utf8');

	const result = await runGlobby(path.join(outside, '**'), {cwd: repository, gitignore: true});
	assert.deepStrictEqual(result.map(file => path.relative(outside, file)).sort(), ['dist/z.js', 'keep.js']);
});

test('gitignore option and suppressErrors option', async () => {
	const temporary = temporaryDirectory();
	fs.mkdirSync(path.join(temporary, 'foo'));
	fs.writeFileSync(path.join(temporary, '.gitignore'), 'baz', 'utf8');
	fs.writeFileSync(path.join(temporary, 'bar'), '', 'utf8');
	fs.writeFileSync(path.join(temporary, 'baz'), '', 'utf8');
	// Block access to "foo", which should be silently ignored.
	fs.chmodSync(path.join(temporary, 'foo'), 0o000);
	const result = await runGlobby('**/*', {cwd: temporary, gitignore: true, suppressErrors: true});
	assert.strictEqual(result.length, 1);
	assert.ok(result.includes('bar'));
});

test('gitignore option loads parent gitignore files from git root', async () => {
	const repository = createTemporaryGitRepository();
	const childDirectory = path.join(repository, 'packages/app');

	fs.mkdirSync(childDirectory, {recursive: true});

	fs.writeFileSync(path.join(repository, '.gitignore'), 'root-ignored.js\n', 'utf8');
	fs.writeFileSync(path.join(childDirectory, '.gitignore'), 'child-ignored.js\n', 'utf8');
	fs.writeFileSync(path.join(childDirectory, 'root-ignored.js'), '', 'utf8');
	fs.writeFileSync(path.join(childDirectory, 'child-ignored.js'), '', 'utf8');
	fs.writeFileSync(path.join(childDirectory, 'kept.js'), '', 'utf8');

	const result = await runGlobby('*.js', {cwd: childDirectory, gitignore: true});
	assert.deepStrictEqual(result.sort(), ['kept.js']);
});

test('gitignore option works with promises-only fs when finding parent gitignores', async () => {
	const repository = createTemporaryGitRepository();
	const childDirectory = path.join(repository, 'packages/app');

	fs.mkdirSync(childDirectory, {recursive: true});

	fs.writeFileSync(path.join(repository, '.gitignore'), 'root-ignored.js\n', 'utf8');
	fs.writeFileSync(path.join(childDirectory, 'root-ignored.js'), '', 'utf8');
	fs.writeFileSync(path.join(childDirectory, 'kept.js'), '', 'utf8');

	const asyncOnlyFs = {
		promises: {
			readFile: fs.promises.readFile.bind(fs.promises),
			stat: fs.promises.stat.bind(fs.promises),
		},
	};

	const result = await globby('*.js', {
		cwd: childDirectory,
		gitignore: true,
		fs: asyncOnlyFs,
	});

	assert.deepStrictEqual(result, ['kept.js']);
});

test('gitignore option only loads parent gitignore files when inside a git repository', async () => {
	const repository = temporaryDirectory();
	const childDirectory1 = path.join(repository, 'child1');
	const childDirectory2 = path.join(repository, 'child2');

	fs.mkdirSync(childDirectory1, {recursive: true});
	fs.mkdirSync(childDirectory2, {recursive: true});

	fs.writeFileSync(path.join(repository, '.gitignore'), 'ignored.js\n', 'utf8');
	fs.writeFileSync(path.join(childDirectory1, 'ignored.js'), '', 'utf8');

	// Test without git repository - parent gitignore should NOT be loaded
	const withoutGitRepository = await runGlobby('*.js', {cwd: childDirectory1, gitignore: true});
	assert.ok(withoutGitRepository.includes('ignored.js'));

	// Add .git directory to make it a git repository
	fs.mkdirSync(path.join(repository, '.git'));
	fs.writeFileSync(path.join(childDirectory2, 'ignored.js'), '', 'utf8');

	// Test with git repository - parent gitignore SHOULD be loaded. Use a different child directory to avoid cache issues
	const withGitRepository = await runGlobby('*.js', {cwd: childDirectory2, gitignore: true});
	assert.ok(!withGitRepository.includes('ignored.js'));
});

test('gitignore option allows child gitignore files to override parent patterns', async () => {
	const repository = createTemporaryGitRepository();
	const childDirectory = path.join(repository, 'packages/app');

	fs.mkdirSync(childDirectory, {recursive: true});

	fs.writeFileSync(path.join(repository, '.gitignore'), '*.js\n', 'utf8');
	fs.writeFileSync(path.join(childDirectory, '.gitignore'), '!keep.js\n', 'utf8');
	fs.writeFileSync(path.join(childDirectory, 'keep.js'), '', 'utf8');
	fs.writeFileSync(path.join(childDirectory, 'drop.js'), '', 'utf8');

	const result = await runGlobby('*.js', {cwd: childDirectory, gitignore: true});
	assert.deepStrictEqual(result, ['keep.js']);
});

test('suppressErrors option with file patterns (issue #166)', async () => {
	const temporary = temporaryDirectory();
	fs.writeFileSync(path.join(temporary, 'validFile.txt'), 'test content', 'utf8');

	// Without suppressErrors, should throw when trying to treat file as directory
	await assert.rejects(
		globby(['validFile.txt', 'validFile.txt/**/*.txt'], {cwd: temporary}),
		{code: 'ENOTDIR'},
	);
	assert.throws(
		() => globbySync(['validFile.txt', 'validFile.txt/**/*.txt'], {cwd: temporary}),
		{code: 'ENOTDIR'},
	);

	// With suppressErrors, should return the valid file and suppress the error
	const asyncResult = await runGlobby(['validFile.txt', 'validFile.txt/**/*.txt'], {
		cwd: temporary,
		suppressErrors: true,
	});
	assert.deepStrictEqual(asyncResult, ['validFile.txt']);
});

test('nested gitignore with negation applies recursively to globby results (issue #255)', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures', 'gitignore-negation-nested');
	const result = await runGlobby('**/*.txt', {cwd, gitignore: true});

	// Both y/a2.txt and y/z/a2.txt should be included despite root .gitignore having 'a*' because y/.gitignore has '!a2.txt' which applies recursively
	assert.ok(result.includes('y/a2.txt'));
	assert.ok(result.includes('y/z/a2.txt'));

	// These should be excluded by 'a*' pattern
	assert.ok(!result.includes('a1.txt'));
	assert.ok(!result.includes('a2.txt'));
	assert.ok(!result.includes('y/a1.txt'));
	assert.ok(!result.includes('y/z/a1.txt'));
});

test('parent directory patterns work with gitignore option (issue #133)', async () => {
	const temporaryParent = temporaryDirectory();
	const temporarySrc = path.join(temporaryParent, 'src');
	const temporaryChild = path.join(temporaryParent, 'child');

	fs.mkdirSync(temporarySrc, {recursive: true});
	fs.mkdirSync(temporaryChild, {recursive: true});

	const srcFile1 = path.join(temporarySrc, 'test1.ts');
	const srcFile2 = path.join(temporarySrc, 'test2.ts');

	fs.writeFileSync(srcFile1, 'content1', 'utf8');
	fs.writeFileSync(srcFile2, 'content2', 'utf8');

	// Add a .gitignore to ensure gitignore processing is active
	fs.writeFileSync(path.join(temporaryParent, '.gitignore'), 'node_modules\n', 'utf8');

	try {
		// Test relative parent directory pattern with gitignore:true
		const relativeResult = await runGlobby('../src/*.ts', {
			cwd: temporaryChild,
			gitignore: true,
			absolute: false,
		});

		assert.deepStrictEqual(relativeResult.sort(), ['../src/test1.ts', '../src/test2.ts']);

		// Test absolute paths with gitignore:true
		const absoluteResult = await runGlobby('../src/*.ts', {
			cwd: temporaryChild,
			gitignore: true,
			absolute: true,
		});

		assert.strictEqual(absoluteResult.length, 2);
		assert.ok(absoluteResult.every(p => path.isAbsolute(p)));
		assert.ok(absoluteResult.some(p => p.endsWith('test1.ts')));
		assert.ok(absoluteResult.some(p => p.endsWith('test2.ts')));

		// Verify it still works with gitignore:false for consistency
		const withoutGitignoreResult = await runGlobby('../src/*.ts', {
			cwd: temporaryChild,
			gitignore: false,
			absolute: false,
		});

		assert.deepStrictEqual(withoutGitignoreResult.sort(), ['../src/test1.ts', '../src/test2.ts']);
	} finally {
		fs.rmSync(temporaryParent, {recursive: true, force: true});
	}
});

test('gitignore directory patterns stop fast-glob traversal', async () => {
	const temporaryCwd = temporaryDirectory();
	const gitignorePath = path.join(temporaryCwd, '.gitignore');
	const keepFile = path.join(temporaryCwd, 'keep.js');
	const nodeModulesFile = path.join(temporaryCwd, 'node_modules/foo/index.js');
	const nestedNodeModulesFile = path.join(temporaryCwd, 'packages/foo/node_modules/bar/index.js');
	fs.writeFileSync(gitignorePath, 'node_modules/\n', 'utf8');
	fs.mkdirSync(path.dirname(nodeModulesFile), {recursive: true});
	fs.mkdirSync(path.dirname(nestedNodeModulesFile), {recursive: true});
	fs.writeFileSync(nodeModulesFile, '', 'utf8');
	fs.writeFileSync(nestedNodeModulesFile, '', 'utf8');
	fs.writeFileSync(keepFile, '', 'utf8');

	const restoreFs = blockNodeModulesTraversal(temporaryCwd);

	try {
		const result = await runGlobby('**/*.js', {
			cwd: temporaryCwd,
			gitignore: true,
		});
		assert.deepStrictEqual(result, ['keep.js']);
	} finally {
		restoreFs();
		fs.rmSync(temporaryCwd, {recursive: true, force: true});
	}
});

test('respects ignoreFiles string option', async () => {
	const actual = await runGlobby('*', {gitignore: false, ignoreFiles: '.gitignore', onlyFiles: false});
	assert.ok(!actual.includes('node_modules'));
});

test('respects ignoreFiles array option', async () => {
	const actual = await runGlobby('*', {gitignore: false, ignoreFiles: ['.gitignore'], onlyFiles: false});
	assert.ok(!actual.includes('node_modules'));
});

test('glob dot files', async () => {
	const actual = await runGlobby('*', {gitignore: false, ignoreFiles: '*gitignore', onlyFiles: false});
	assert.ok(!actual.includes('node_modules'));
});

test('`{extension: false}` and `expandDirectories.extensions` option', async () => {
	for (const fixtureCwd of getPathValues(fixtureDirectoryName)) {
		assert.deepStrictEqual(
			// eslint-disable-next-line no-await-in-loop
			await runGlobby('*', {
				cwd: fixtureCwd,
				extension: false,
				expandDirectories: {
					extensions: [
						'md',
						'tmp',
					],
				},
			}),
			[
				'a.tmp',
				'b.tmp',
				'c.tmp',
				'd.tmp',
				'e.tmp',
			],
		);
	}
});

test('throws when specifying a file as cwd', async () => {
	for (const file of getPathValues(path.resolve('fixtures/gitignore/bar.js'))) {
		// eslint-disable-next-line no-await-in-loop
		await assert.rejects(globby('.', {cwd: file}), cwdDirectoryError);
		// eslint-disable-next-line no-await-in-loop
		await assert.rejects(globby('*', {cwd: file}), cwdDirectoryError);
		assert.throws(() => globbySync('.', {cwd: file}), cwdDirectoryError);
		assert.throws(() => globbySync('*', {cwd: file}), cwdDirectoryError);
		assert.throws(() => globbyStream('.', {cwd: file}), cwdDirectoryError);
		assert.throws(() => globbyStream('*', {cwd: file}), cwdDirectoryError);
	}
});

test('throws when specifying a file as cwd - isDynamicPattern', () => {
	for (const file of getPathValues(path.resolve('fixtures/gitignore/bar.js'))) {
		assert.throws(() => {
			isDynamicPattern('.', {cwd: file});
		}, cwdDirectoryError);

		assert.throws(() => {
			isDynamicPattern('*', {cwd: file});
		}, cwdDirectoryError);
	}
});

// The ignore-file functions search the cwd the same way, so they reject a file with the same message instead of letting the search report a filesystem error.
test('throws when specifying a file as cwd - ignore file functions', async () => {
	for (const file of getPathValues(path.resolve('fixtures/gitignore/bar.js'))) {
		// eslint-disable-next-line no-await-in-loop
		await assert.rejects(isGitIgnored({cwd: file}), cwdDirectoryError);
		// eslint-disable-next-line no-await-in-loop
		await assert.rejects(isIgnoredByIgnoreFiles('**/.gitignore', {cwd: file}), cwdDirectoryError);
		assert.throws(() => isGitIgnoredSync({cwd: file}), cwdDirectoryError);
		assert.throws(() => isIgnoredByIgnoreFilesSync('**/.gitignore', {cwd: file}), cwdDirectoryError);
	}
});

test('don\'t throw when specifying a non-existing cwd directory', async () => {
	for (const cwd of getPathValues('/unknown')) {
		// eslint-disable-next-line no-await-in-loop
		const actual = await runGlobby('.', {cwd});
		assert.strictEqual(actual.length, 0);
	}
});

// A path comes back normalized whichever search found it first, and an entry carries one, so the two result shapes have to spell a path the same way: `markDirectories` left the entry with a trailing separator where the string form had none.

test('gitignore option and stats option', async () => {
	const result = await runGlobby('fixtures/gitignore/*', {gitignore: true, stats: true});
	assert.strictEqual(result.length, 1);
	assert.ok(result[0].path);
});

test('unique when using stats option', async () => {
	const result = await runGlobby(['a.tmp', '*.tmp'], {cwd: originalCwd, stats: true});
	assert.ok(isUnique(result.map(({path: filePath}) => filePath)));
});

// Known limitation: ** in parentheses doesn't work (fast-glob #484)
test('** inside parentheses', {skip: 'Known failure: a globstar inside parentheses matches nothing (https://github.com/mrmlnc/fast-glob/issues/484)'}, async () => {
	const testDir = temporaryDirectory();
	fs.mkdirSync(path.join(testDir, 'test/utils'), {recursive: true});
	fs.writeFileSync(path.join(testDir, 'test/utils/file.js'), '');

	const result1 = await runGlobby('test(/utils/**)', {cwd: testDir});
	const result2 = await runGlobby('test/utils/**', {cwd: testDir});

	// This fails because ** in parentheses returns empty array
	assert.deepStrictEqual(result1, result2);
});

// Known limitation: patterns with quotes may not work (fast-glob #494)
test('patterns with quotes in path segments', {skip: 'Known failure: a quoted path segment does not match (https://github.com/mrmlnc/fast-glob/issues/494)'}, async () => {
	const testDir = temporaryDirectory();
	const quotedDir = path.join(testDir, '"quoted"');
	fs.mkdirSync(quotedDir, {recursive: true});
	fs.writeFileSync(path.join(quotedDir, 'file.js'), '');

	const result = await runGlobby('"quoted"/**', {cwd: testDir});

	// This fails because quoted paths don't match correctly
	assert.deepStrictEqual(result, ['"quoted"/file.js']);
});

test('filter function manages path cache efficiently', async () => {
	// This test verifies that the path cache is managed properly. The seen Set should NOT be cleared as it's needed for deduplication
	const temporary = temporaryDirectory();

	// Create test files - some that will be ignored and some that won't
	for (let i = 0; i < 50; i++) {
		fs.writeFileSync(path.join(temporary, `file${i}.txt`), 'content');
		fs.writeFileSync(path.join(temporary, `ignored${i}.txt`), 'content');
	}

	// Create a gitignore to trigger path resolution
	fs.writeFileSync(path.join(temporary, '.gitignore'), 'ignored*.txt\n');

	// This should work correctly with path cache management
	const result = await runGlobby('*.txt', {cwd: temporary, gitignore: true});

	// Should have files but not the ignored ones
	const ignoredFiles = result.filter(f => f.startsWith('ignored'));
	assert.strictEqual(ignoredFiles.length, 0, 'No ignored files should be returned');
	assert.strictEqual(result.length, 50, 'Should have exactly 50 non-ignored files');
	assert.ok(result.every(f => f.startsWith('file')), 'All results should be file*.txt');
});

test('parent gitignore files are found and cached correctly', async () => {
	const repository = createTemporaryGitRepository();
	const child1 = path.join(repository, 'packages/app1');
	const child2 = path.join(repository, 'packages/app2');

	fs.mkdirSync(child1, {recursive: true});
	fs.mkdirSync(child2, {recursive: true});

	// Create gitignore files
	fs.writeFileSync(path.join(repository, '.gitignore'), 'root-ignored.js\n');
	fs.writeFileSync(path.join(child1, '.gitignore'), 'child1-ignored.js\n');
	fs.writeFileSync(path.join(child2, '.gitignore'), 'child2-ignored.js\n');

	// Test files
	fs.writeFileSync(path.join(child1, 'root-ignored.js'), '');
	fs.writeFileSync(path.join(child1, 'child1-ignored.js'), '');
	fs.writeFileSync(path.join(child1, 'kept.js'), '');

	const result = await runGlobby('*.js', {cwd: child1, gitignore: true});
	assert.deepStrictEqual(result.sort(), ['kept.js']);

	// Second call should use cache
	const result2 = await runGlobby('*.js', {cwd: child1, gitignore: true});
	assert.deepStrictEqual(result2.sort(), ['kept.js']);
});

test('filter function caches resolved paths for performance', async () => {
	const temporary = temporaryDirectory();

	// Create test files
	for (let i = 0; i < 100; i++) {
		fs.writeFileSync(path.join(temporary, `file${i}.txt`), 'content');
	}

	// Create gitignore
	fs.writeFileSync(path.join(temporary, '.gitignore'), 'file5*.txt\n');

	// This should use path caching for repeated path resolution
	const result = await runGlobby('*.txt', {cwd: temporary, gitignore: true});

	// Verify files starting with file5 are ignored
	const hasFile5x = result.some(file => file.startsWith('file5'));
	assert.ok(!hasFile5x);

	// Other files should be present
	assert.ok(result.includes('file1.txt'));
	assert.ok(result.includes('file60.txt'));
});

test('handles string ignore option - async', async () => {
	const temporary = temporaryDirectory();
	// Create test files
	for (const element of fixture) {
		fs.writeFileSync(path.join(temporary, element), '');
	}

	const result = await runGlobby('*.tmp', {
		ignore: 'a.tmp',
		cwd: temporary,
	});

	assert.ok(!result.includes('a.tmp'), 'should exclude ignored file');
	assert.ok(result.includes('b.tmp'), 'should include non-ignored file');
});

test('handles string ignore option - sync', () => {
	const temporary = temporaryDirectory();
	// Create test files
	for (const element of fixture) {
		fs.writeFileSync(path.join(temporary, element), '');
	}

	const result = globbySync('*.tmp', {
		ignore: 'a.tmp',
		cwd: temporary,
	});

	assert.ok(!result.includes('a.tmp'), 'should exclude ignored file');
	assert.ok(result.includes('b.tmp'), 'should include non-ignored file');
});

test('handles string ignore with negative patterns', async () => {
	const temporary = temporaryDirectory();
	// Create test files
	for (const element of fixture) {
		fs.writeFileSync(path.join(temporary, element), '');
	}

	const result = await runGlobby(['*.tmp', '!b.tmp'], {
		ignore: 'c.tmp',
		cwd: temporary,
	});

	assert.ok(!result.includes('b.tmp'), 'negative pattern should exclude file');
	assert.ok(!result.includes('c.tmp'), 'ignore option should exclude file');
	assert.ok(result.includes('a.tmp'), 'should include non-ignored file');
});

test('handles string ignore with directory expansion', async () => {
	const temporary = temporaryDirectory();
	fs.mkdirSync(path.join(temporary, 'subdir'), {recursive: true});
	fs.writeFileSync(path.join(temporary, 'subdir', 'file.txt'), 'content');

	const result = await runGlobby('subdir', {
		ignore: '.git',
		expandDirectories: true,
		cwd: temporary,
	});

	assert.ok(Array.isArray(result), 'should return an array');
	assert.ok(result.some(file => file.includes('file.txt')), 'should find file in directory');
});

test('handles custom fs with callback-style stat', async () => {
	const temporary = temporaryDirectory();
	// Create test files
	for (const element of fixture) {
		fs.writeFileSync(path.join(temporary, element), '');
	}

	const customFs = {
		// Use a callback-style stat, including for the working directory check.
		stat: fs.stat,
	};

	// This used to fail with "callback must be a function"
	const result = await runGlobby('*.tmp', {
		fs: customFs,
		expandDirectories: false,
		cwd: temporary,
	});

	assert.ok(Array.isArray(result), 'should handle callback-style fs.stat');
});

test('handles custom fs with callback-style readFile', async () => {
	const temporary = temporaryDirectory();
	// Create test files
	for (const element of fixture) {
		fs.writeFileSync(path.join(temporary, element), '');
	}

	const customFs = {
		readFile(filePath, encoding, callback) {
			// Handle both (path, callback) and (path, encoding, callback)
			if (typeof encoding === 'function') {
				callback = encoding;
				encoding = undefined;
			}

			// Simulate callback-style readFile
			process.nextTick(() => {
				if (filePath.endsWith('.gitignore')) {
					// Return string when encoding is specified
					const content = encoding === 'utf8' ? 'a.tmp' : Buffer.from('a.tmp');
					callback(null, content);
				} else {
					callback(new Error('File not found'));
				}
			});
		},
		// The callback cannot answer synchronously, so a fs implementation that has one offers this too. Without it, `globbySync()` has no way to read an ignore file and falls back to the real fs, which answers about a filesystem this one stands in for.
		readFileSync(filePath, encoding) {
			return encoding === 'utf8' && filePath.endsWith('.gitignore') ? 'a.tmp' : Buffer.from('a.tmp');
		},
	};

	// Create a .gitignore file
	fs.writeFileSync(path.join(temporary, '.gitignore'), 'dummy');

	// This used to fail with "callback must be a function"
	await runGlobby('*.tmp', {
		gitignore: true,
		fs: customFs,
		expandDirectories: false,
		cwd: temporary,
	});
});

test('integration test with string ignore and custom fs', async () => {
	const temporary = temporaryDirectory();
	// Create test files
	for (const element of fixture) {
		fs.writeFileSync(path.join(temporary, element), '');
	}

	const customFs = {
		promises: {
			stat: fs.promises.stat,
			async readFile(_filePath, encoding) {
				// Return string when encoding is specified (as ignore.js expects)
				return encoding === 'utf8' ? '' : Buffer.from('');
			},
		},
	};

	// Combines string ignore (fix #1) with custom fs (fixes #2-3)
	await runGlobby('*.tmp', {
		ignore: 'a.tmp',
		gitignore: true,
		fs: customFs,
		expandDirectories: false,
		cwd: temporary,
	});
});
