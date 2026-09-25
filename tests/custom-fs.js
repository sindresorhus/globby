import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import assert from 'node:assert/strict';
import test from 'node:test';
import {temporaryDirectory} from 'tempy';
import {
	globby,
	globbySync,
	globbyStream,
	isGitIgnored,
	isGitIgnoredSync,
} from '../index.js';

// A legacy fs implementation offers its methods as callbacks and has no `promises` object, so globby has to fall back to promisifying them. Everything such an implementation answers then has to come from it, since reading from the real filesystem instead decides the outcome from a place the caller never pointed at, while the custom one is silently used only where the two happen to agree.
const createLegacyFs = ({readContent, hasPath = () => true}) => {
	const missing = () => Object.assign(new Error('ENOENT: no such file or directory'), {code: 'ENOENT'});
	const legacyFs = {
		...fs,
		promises: undefined,
		readFile(filePath, encoding, callback) {
			process.nextTick(() => {
				callback(undefined, readContent(String(filePath)));
			});
		},
		readFileSync(filePath) {
			return readContent(String(filePath));
		},
		stat(filePath, callback) {
			process.nextTick(() => {
				if (hasPath(String(filePath))) {
					callback(undefined, {isDirectory: () => true, isFile: () => false});
					return;
				}

				callback(missing());
			});
		},
		statSync(filePath) {
			if (hasPath(String(filePath))) {
				return {isDirectory: () => true, isFile: () => false};
			}

			throw missing();
		},
	};

	return legacyFs;
};

const readIgnoreFile = (filePath, content) => filePath.endsWith('.gitignore') ? content : '';

const createFixture = () => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'src'));
	fs.writeFileSync(path.join(cwd, 'src', 'a.js'), '');
	fs.writeFileSync(path.join(cwd, 'src', 'b.js'), '');
	fs.writeFileSync(path.join(cwd, 'src', '.gitignore'), 'b.js\n');
	return cwd;
};

test('reads the ignore files with a custom fs that only offers a callback readFile', async () => {
	const cwd = createFixture();
	const legacyFs = createLegacyFs({readContent: filePath => readIgnoreFile(filePath, 'a.js\n')});

	assert.deepStrictEqual(await globby('**/*.js', {cwd, gitignore: true, fs: legacyFs}), ['src/b.js']);
	assert.deepStrictEqual(globbySync('**/*.js', {cwd, gitignore: true, fs: legacyFs}), ['src/b.js']);
});

test('a custom fs that only offers a callback readFile can hide an ignore file that exists', async () => {
	const cwd = createFixture();
	const legacyFs = createLegacyFs({readContent: filePath => readIgnoreFile(filePath, '')});

	assert.deepStrictEqual(await globby('**/*.js', {cwd, gitignore: true, fs: legacyFs}), ['src/a.js', 'src/b.js']);
	assert.deepStrictEqual(globbySync('**/*.js', {cwd, gitignore: true, fs: legacyFs}), ['src/a.js', 'src/b.js']);
});

test('does not find a git root through the real fs when the custom one has no stat', async () => {
	const repository = temporaryDirectory();
	fs.mkdirSync(path.join(repository, '.git'));
	fs.mkdirSync(path.join(repository, 'sub'));
	fs.writeFileSync(path.join(repository, '.gitignore'), 'parent.js\n');
	fs.writeFileSync(path.join(repository, 'parent.js'), '');
	fs.writeFileSync(path.join(repository, 'sub', 'parent.js'), '');
	fs.writeFileSync(path.join(repository, 'sub', '.gitignore'), '');

	const cwd = path.join(repository, 'sub');
	// The `.git` directory is on the real filesystem, but the custom fs reports it as missing, so there is no repository and no `.gitignore` above the cwd to read.
	const legacyFs = createLegacyFs({
		readContent: filePath => readIgnoreFile(filePath, fs.readFileSync(filePath, 'utf8')),
		hasPath: filePath => path.basename(filePath) !== '.git',
	});

	assert.deepStrictEqual(await globby('*.js', {cwd, gitignore: true, fs: legacyFs}), ['parent.js']);
	assert.deepStrictEqual(globbySync('*.js', {cwd, gitignore: true, fs: legacyFs}), ['parent.js']);
});

test('a custom fs without statSync still gets the directory check on cwd', async () => {
	const cwd = createFixture();
	const file = path.join(cwd, 'src', 'a.js');

	await assert.rejects(
		globby('**/*.js', {cwd: file, fs: {}}),
		{message: `The \`cwd\` option must be a path to a directory, got: ${file}`},
	);
	assert.throws(
		() => globbySync('**/*.js', {cwd: file, fs: {}}),
		{message: `The \`cwd\` option must be a path to a directory, got: ${file}`},
	);
});

// A custom fs that answers everything the search needs except `stat` still has a repository above the cwd, and the two predicates have to agree on that: the async one falls back to the real fs for the method the custom one does not offer, and the sync one did not, so it read none of the ignore files above the cwd.
test('the sync and async predicates agree on where the repository is', async () => {
	const repository = temporaryDirectory();
	fs.mkdirSync(path.join(repository, '.git'), {recursive: true});
	fs.mkdirSync(path.join(repository, 'sub'), {recursive: true});
	fs.writeFileSync(path.join(repository, '.gitignore'), 'parent.log\n');
	fs.writeFileSync(path.join(repository, 'parent.log'), '');
	fs.writeFileSync(path.join(repository, 'sub', 'own.log'), '');

	const cwd = path.join(repository, 'sub');
	const fsImplementation = {
		...fs, stat: undefined, statSync: undefined, promises: {...fs.promises, stat: undefined},
	};

	const asynchronous = await isGitIgnored({cwd, fs: fsImplementation});
	const synchronous = isGitIgnoredSync({cwd, fs: fsImplementation});

	assert.ok(asynchronous('../parent.log'), 'the rule above the cwd should apply');
	assert.strictEqual(synchronous('../parent.log'), asynchronous('../parent.log'));
});

// A custom fs that offers `stat` and `readFile` only in their sync form answers both halves: the async half can call them itself, and going to the real file system instead found no repository and read no ignore file there.
test('the sync and async globs read a custom fs that only offers sync methods', async () => {
	const repository = temporaryDirectory();
	fs.mkdirSync(path.join(repository, 'sub'), {recursive: true});
	fs.writeFileSync(path.join(repository, 'sub', 'x.js'), '');
	fs.writeFileSync(path.join(repository, 'sub', 'y.js'), '');
	fs.writeFileSync(path.join(repository, '.gitignore'), '');

	const virtualGitDirectory = path.join(repository, '.git');
	const virtualIgnoreFile = path.join(repository, '.gitignore');
	const fsImplementation = {
		...fs,
		promises: {},
		stat: undefined,
		readFile: undefined,
		statSync(filePath, ...arguments_) {
			return String(filePath) === virtualGitDirectory ? fs.statSync(repository) : fs.statSync(filePath, ...arguments_);
		},
		readFileSync(filePath, ...arguments_) {
			return String(filePath) === virtualIgnoreFile ? 'x.js\n' : fs.readFileSync(filePath, ...arguments_);
		},
	};

	const options = {cwd: path.join(repository, 'sub'), gitignore: true, fs: fsImplementation};
	assert.deepStrictEqual(globbySync('*.js', options), ['y.js']);
	assert.deepStrictEqual(await globby('*.js', options), ['y.js']);
	assert.deepStrictEqual(await globbyStream('*.js', options).toArray(), ['y.js']);
	assert.ok((await isGitIgnored(options))('x.js'));
});

// The same fallback is what tells a directory pattern from a file name of the same shape, and what lets the filter recognize a directory the rules exclude. Without it the async half expanded no directory and excluded no ignored one, while the sync half, which falls back, did both.
test('the sync and async globs agree on what is a directory', async () => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'src'), {recursive: true});
	fs.mkdirSync(path.join(cwd, 'build'), {recursive: true});
	fs.writeFileSync(path.join(cwd, 'src', 'a.js'), '');
	fs.writeFileSync(path.join(cwd, 'build', 'out.js'), '');
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'build/\n');

	const fsImplementation = {
		...fs, stat: undefined, statSync: undefined, promises: {...fs.promises, stat: undefined},
	};

	assert.deepStrictEqual(await globby('src', {cwd, fs: fsImplementation}), ['src/a.js']);
	assert.deepStrictEqual(globbySync('src', {cwd, fs: fsImplementation}), ['src/a.js']);

	const options = {
		cwd, gitignore: true, onlyFiles: false, fs: fsImplementation,
	};
	assert.deepStrictEqual(await globby('**', options), ['src', 'src/a.js']);
	assert.deepStrictEqual(globbySync('**', options), ['src', 'src/a.js']);
});

// A custom fs that answers with a promise and takes no callback left the promisified read waiting for a callback that never came, so the promise it returned never settled and `globby()` neither resolved nor rejected.
test('a custom fs that answers with a promise is read without a callback', async () => {
	const cwd = createFixture();
	const promiseFs = {
		...fs,
		promises: undefined,
		readFileSync: undefined,
		statSync: undefined,
		async readFile(filePath, encoding) {
			return fs.readFileSync(filePath, encoding);
		},
		stat(filePath, callback) {
			process.nextTick(() => {
				try {
					callback(undefined, fs.statSync(filePath));
				} catch (error) {
					callback(error);
				}
			});
		},
	};

	const result = await globby('**/*.js', {cwd, gitignore: true, fs: promiseFs});
	assert.deepStrictEqual(result, ['src/a.js']);
});

test('an async callback filesystem method keeps its callback value', async () => {
	const cwd = createFixture();
	const customFs = {
		...fs,
		promises: undefined,
		async readFile(filePath, encoding, callback) {
			const content = await fs.promises.readFile(filePath, encoding);
			callback(null, content);
		},
	};
	const options = {cwd, gitignore: true, fs: customFs};

	assert.deepStrictEqual(await globby('**/*.js', options), ['src/a.js']);
	assert.deepStrictEqual(await globbyStream('**/*.js', options).toArray(), ['src/a.js']);
	const isIgnored = await isGitIgnored(options);
	assert.equal(isIgnored('src/b.js'), true);
});

test('an async callback filesystem method keeps its callback error', async () => {
	const cwd = createFixture();
	const error = Object.assign(new Error('Cannot read ignore file'), {code: 'EACCES'});
	const customFs = {
		...fs,
		promises: undefined,
		async readFile(filePath, encoding, callback) {
			await Promise.resolve();
			callback(error);
		},
	};
	const options = {cwd, gitignore: true, fs: customFs};

	await assert.rejects(globby('**/*.js', options), {cause: error});
	await assert.rejects(globbyStream('**/*.js', options).toArray(), {cause: error});
	await assert.rejects(isGitIgnored(options), {cause: error});
});

test('an async callback reader waits for content after its promise resolves', async t => {
	const cwd = createFixture();
	t.after(() => {
		fs.rmSync(cwd, {recursive: true, force: true});
	});
	const customFs = {
		async readFile(filePath, encoding, callback) {
			fs.readFile(filePath, encoding, callback); // eslint-disable-line n/prefer-promises/fs -- Exercise a callback that completes after the async method returns.
		},
	};
	const options = {cwd, gitignore: true, fs: customFs};

	assert.deepStrictEqual(await globby('**/*.js', options), ['src/a.js']);
	assert.deepStrictEqual(await globbyStream('**/*.js', options).toArray(), ['src/a.js']);
	const isIgnored = await isGitIgnored(options);
	assert.equal(isIgnored('src/b.js'), true);
});

test('an async callback reader waits for an error after its promise resolves', async t => {
	const cwd = createFixture();
	t.after(() => {
		fs.rmSync(cwd, {recursive: true, force: true});
	});
	const error = Object.assign(new Error('Cannot read ignore file'), {code: 'EACCES'});
	const customFs = {
		async readFile(filePath, encoding, callback) {
			setImmediate(() => {
				callback(error);
			});
		},
	};
	const options = {cwd, gitignore: true, fs: customFs};

	await assert.rejects(globby('**/*.js', options), {cause: error});
	await assert.rejects(globbyStream('**/*.js', options).toArray(), {cause: error});
	await assert.rejects(isGitIgnored(options), {cause: error});
});

test('a promise-only filesystem method keeps its rejection', async () => {
	const cwd = createFixture();
	const error = Object.assign(new Error('Cannot read ignore file'), {code: 'EACCES'});
	const customFs = {
		...fs,
		promises: undefined,
		async readFile() {
			throw error;
		},
	};
	const options = {cwd, gitignore: true, fs: customFs};

	await assert.rejects(globby('**/*.js', options), {cause: error});
	await assert.rejects(globbyStream('**/*.js', options).toArray(), {cause: error});
	await assert.rejects(isGitIgnored(options), {cause: error});
});

test('filesystem read methods preserve promise, callback, and sync precedence', async () => {
	const cwd = createFixture();
	const customFs = {
		...fs,
		promises: {
			...fs.promises,
			async readFile(filePath) {
				return readIgnoreFile(String(filePath), 'a.js\n');
			},
		},
		readFile(filePath, encoding, callback) {
			callback(null, readIgnoreFile(String(filePath), 'b.js\n'));
		},
		readFileSync() {
			return '';
		},
	};
	const options = {cwd, gitignore: true, fs: customFs};

	assert.deepStrictEqual(await globby('**/*.js', options), ['src/b.js']);
	assert.deepStrictEqual(await globbyStream('**/*.js', options).toArray(), ['src/b.js']);
	assert.deepStrictEqual(globbySync('**/*.js', options), ['src/a.js', 'src/b.js']);

	customFs.promises.readFile = undefined;
	assert.deepStrictEqual(await globby('**/*.js', options), ['src/a.js']);
	assert.deepStrictEqual(await globbyStream('**/*.js', options).toArray(), ['src/a.js']);
	assert.deepStrictEqual(globbySync('**/*.js', options), ['src/a.js', 'src/b.js']);
});

// The search for the ignore files does not follow symbolic links, so it reads the tree with `lstat`, which `fast-glob` calls on the object it is given. A custom fs that does not offer it stopped the search with `settings.fs.lstat is not a function`, where every other step falls back to the real file system for a method the custom one leaves out.
test('a custom fs without lstat still reads the ignore files', async () => {
	const cwd = createFixture();
	const withoutLstat = {...fs, lstat: undefined, lstatSync: undefined};

	assert.deepStrictEqual(await globby('**/*.js', {cwd, gitignore: true, fs: withoutLstat}), ['src/a.js']);
	assert.deepStrictEqual(globbySync('**/*.js', {cwd, gitignore: true, fs: withoutLstat}), ['src/a.js']);
	assert.deepStrictEqual(await globby('**/*.js', {cwd, fs: withoutLstat}), ['src/a.js', 'src/b.js']);
});

// The search reads the methods the fs object owns, so a custom fs that leaves out one search method, or that is a class instance, still has its own methods read, and the real one stands in only for what it leaves out.
test('a custom fs is read for every search method it offers', async () => {
	const cwd = createFixture();
	const withoutB = entries => entries.filter(entry => (entry.name ?? entry) !== 'b.js');
	const withoutLstat = {
		readdir(filePath, options, callback) {
			fs.readdir(filePath, options, (error, entries) => callback(error, entries && withoutB(entries))); // eslint-disable-line n/prefer-promises/fs
		},
		readdirSync: (filePath, options) => withoutB(fs.readdirSync(filePath, options)),
		stat: fs.stat,
		statSync: fs.statSync,
	};

	class HidingFs {
		readdir(filePath, options, callback) {
			withoutLstat.readdir(filePath, options, callback);
		}

		readdirSync(filePath, options) {
			return withoutLstat.readdirSync(filePath, options);
		}
	}

	for (const customFs of [withoutLstat, new HidingFs()]) {
		assert.deepStrictEqual(await globby('**/*.js', {cwd, fs: customFs}), ['src/a.js']); // eslint-disable-line no-await-in-loop
		assert.deepStrictEqual(globbySync('**/*.js', {cwd, fs: customFs}), ['src/a.js']);
		assert.deepStrictEqual(await globbyStream('**/*.js', {cwd, fs: customFs}).toArray(), ['src/a.js']); // eslint-disable-line no-await-in-loop
	}
});

// A custom fs that offers `stat` in one form only is asked for it in that form by both halves: the async half can call `statSync` itself, and going to the real file system for it instead meant that whether a pattern named a directory in the custom fs's own tree was answered from that tree in one half and from the real one in the other.
test('a custom fs that offers only statSync answers the directory check for both halves', async () => {
	const cwd = createFixture();
	const asked = [];
	const customFs = {
		...fs,
		promises: {},
		stat: undefined,
		statSync(filePath, ...arguments_) {
			asked.push(String(filePath));
			return fs.statSync(filePath, ...arguments_);
		},
	};

	assert.deepStrictEqual(await globby('src', {cwd, fs: customFs}), ['src/a.js', 'src/b.js']);
	assert.ok(asked.includes(path.join(cwd, 'src')), 'the async half should ask the custom fs about the directory');

	const askedBeforeTheSyncHalf = asked.length;
	assert.deepStrictEqual(globbySync('src', {cwd, fs: customFs}), ['src/a.js', 'src/b.js']);
	assert.ok(asked.includes(path.join(cwd, 'src')), 'the sync half should ask the custom fs about the directory');
	assert.ok(asked.length > askedBeforeTheSyncHalf, 'the sync half should ask the custom fs at all');
});

// A custom fs can be a class instance, whose methods live on its prototype, and globby asks the custom fs itself about a path rather than only handing it to a search. A completed copy of the instance that held only what the instance owns would answer those from the real file system instead, and a path the custom fs calls a file would be read as a directory.
test('a custom fs that is a class instance is asked about a path', async () => {
	const cwd = createFixture();

	// It calls `src` a file, so a pattern naming it is left as it is rather than expanded.
	class NoDirectoriesFs {
		statSync(filePath) {
			return fs.statSync(filePath === path.join(cwd, 'src') ? path.join(filePath, 'a.js') : filePath);
		}
	}

	assert.deepStrictEqual(await globby('src', {cwd, fs: new NoDirectoriesFs()}), ['src']);
	assert.deepStrictEqual(globbySync('src', {cwd, fs: new NoDirectoriesFs()}), ['src']);
	assert.deepStrictEqual(await globby('**/*.js', {cwd, fs: new NoDirectoriesFs()}), ['src/a.js', 'src/b.js']);
});

// The tree below does not exist on disk, so every path in it has to come from the custom fs. The members it needs are own properties of a plain object, because fast-glob copies the object's own enumerable members onto its own adapter, and its callbacks are called with `null` for no error, because its stream reader compares the error against `null` rather than testing it for truthiness: `callback(undefined, stats)` rejects with `undefined` and the error filter then reads a property of nothing.
const createVirtualFs = () => {
	const directories = new Set(['/virtual', '/virtual/src', '/virtual/src/deep', '/virtual/build']);
	const files = new Map([
		['/virtual/.gitignore', 'build/\n'],
		['/virtual/a.js', ''],
		['/virtual/src/c.js', ''],
		['/virtual/src/deep/d.js', ''],
		['/virtual/build/out.js', ''],
	]);

	const failure = (code, filePath) => {
		const error = new Error(`${code}: ${filePath}`);
		error.code = code;
		return error;
	};

	// A `Dirent` answers seven questions, and fast-glob builds one out of a stats object.
	const statsFor = (isDirectory, isFile) => ({
		isBlockDevice: () => false,
		isCharacterDevice: () => false,
		isDirectory: () => isDirectory,
		isFIFO: () => false,
		isFile: () => isFile,
		isSocket: () => false,
		isSymbolicLink: () => false,
	});

	const statFor = filePath => {
		if (directories.has(filePath)) {
			return statsFor(true, false);
		}

		return files.has(filePath) ? statsFor(false, true) : undefined;
	};

	const statSync = filePath => {
		const stats = statFor(String(filePath));
		if (!stats) {
			throw failure('ENOENT', String(filePath));
		}

		return stats;
	};

	const readdirSync = filePath => {
		const directory = String(filePath);
		if (!directories.has(directory)) {
			throw failure('ENOTDIR', directory);
		}

		const names = new Set();
		for (const known of [...directories, ...files.keys()]) {
			if (known.startsWith(`${directory}/`) && !known.slice(directory.length + 1).includes('/')) {
				names.add(known.slice(directory.length + 1));
			}
		}

		return [...names].map(name => ({
			...statsFor(directories.has(`${directory}/${name}`), files.has(`${directory}/${name}`)),
			name,
		}));
	};

	const readFileSync = filePath => {
		const content = files.get(String(filePath));
		if (content === undefined) {
			throw failure('ENOENT', String(filePath));
		}

		return content;
	};

	const settle = (work, callback) => {
		queueMicrotask(() => {
			try {
				callback(null, work());
			} catch (error) {
				callback(error);
			}
		});
	};

	const virtualFs = {
		statSync,
		lstatSync: statSync,
		stat: (filePath, callback) => settle(() => statSync(filePath), callback),
		lstat: (filePath, callback) => settle(() => statSync(filePath), callback),
		readdirSync,

		// `fs.readdir` takes the options as an optional second argument, and which of the two forms the caller uses decides which one this gets.
		readdir(filePath, options, callback) {
			settle(() => readdirSync(filePath), typeof options === 'function' ? options : callback);
		},
		readFileSync,
		promises: {
			stat: async filePath => statSync(filePath),
			readFile: async filePath => readFileSync(filePath),
		},
	};

	return virtualFs;
};

test('every entry point reads a tree that only the custom fs has', async () => {
	const fsImplementation = createVirtualFs();
	const options = {cwd: '/virtual', gitignore: true, fs: fsImplementation};
	const expected = ['a.js', 'src/c.js', 'src/deep/d.js'];

	const asynchronous = await globby('**/*', options);
	const withIgnoreFiles = await globby('**/*', {...options, ignoreFiles: '**/.gitignore'});
	assert.deepStrictEqual(asynchronous.sort(), expected);
	assert.deepStrictEqual(globbySync('**/*', options).sort(), expected);
	assert.deepStrictEqual(await globbyStream('**/*', options).toArray(), expected);
	assert.deepStrictEqual(withIgnoreFiles.sort(), expected);

	const isIgnored = await isGitIgnored({cwd: '/virtual', fs: fsImplementation});
	assert.ok(isIgnored('/virtual/build/out.js'), 'the ignore file in the tree is read');
	assert.ok(!isIgnored('/virtual/src/c.js'));
	assert.ok(isGitIgnoredSync({cwd: '/virtual', fs: fsImplementation})('/virtual/build/out.js'));
});

// A path that falls outside the base directory is answered for by its real path, and the real path is the one the custom fs knows, so a path that only the custom fs can resolve into the tree is ignored the same way one inside it is.
test('the predicate asks the custom fs for the real path of a path outside the tree', async () => {
	const fsImplementation = createVirtualFs();
	fsImplementation.realpathSync = filePath => path.resolve(filePath) === '/elsewhere/build' ? '/virtual/build' : path.resolve(filePath);

	const isIgnored = await isGitIgnored({cwd: '/virtual', fs: fsImplementation});
	assert.ok(isIgnored('/elsewhere/build/'), 'the path the custom fs resolves into the tree is ignored');
	assert.ok(!isIgnored('/elsewhere/other/'), 'a path that resolves outside the tree is not');
	assert.ok(isGitIgnoredSync({cwd: '/virtual', fs: fsImplementation})('/elsewhere/build/'));
});

// A value that is not an object answers for nothing, which is what no `fs` at all means, so the real file system is read from. Building a completed object on top of it threw over the value itself.
test('a custom fs that is not an object is no custom fs', () => {
	const cwd = createFixture();
	const expected = globbySync('**/*.js', {cwd});
	const results = [5, 'x', true, Symbol('fs')].map(fsImplementation => globbySync('**/*.js', {cwd, fs: fsImplementation}));

	assert.deepStrictEqual(results, [expected, expected, expected, expected]);
});

// Every method a custom fs can leave out has to leave the answer alone: the real file system answers for what the custom one does not offer, and it answers the same, so the answer is the one the search gives with no custom fs at all. A member left as `undefined` rather than absent is the harder case, since it shadows the one that would be filled in for it.
test('a custom fs missing any one of its methods answers the same', () => {
	const cwd = createFixture();
	const options = {cwd, gitignore: true, dot: true};
	const expected = globbySync('**/*.js', options);
	assert.ok(expected.length > 0, 'the fixture has files of its own to find');

	const without = (fsImplementation, ...members) => {
		const partial = {...fsImplementation, promises: {...fsImplementation.promises}};
		for (const member of members) {
			const [head, tail] = member.split('.', 2);
			if (tail === undefined) {
				partial[head] = undefined;
			} else {
				partial.promises[tail] = undefined;
			}
		}

		return partial;
	};

	const members = [
		'stat',
		'statSync',
		'lstat',
		'lstatSync',
		'readdir',
		'readdirSync',
		'realpathSync',
		'readFile',
		'readFileSync',
		'promises.stat',
		'promises.readFile',
	];

	for (const member of members) {
		assert.deepStrictEqual(globbySync('**/*.js', {...options, fs: without(fs, member)}), expected, `without ${member}`);
	}

	// And a few at once, which is what a partial fs written as a spread of the real one looks like.
	assert.deepStrictEqual(globbySync('**/*.js', {...options, fs: without(fs, 'lstat', 'lstatSync', 'readFileSync', 'promises.readFile')}), expected);
});

// The directory check asks the entry with `lstat`, which tells a link from a directory, and falls back to the custom `stat` when the fs offers no `lstat`: the tree it answers for is not on the real file system, so the real `lstat` reports every path in it as missing and a directory the rules exclude comes back.
test('a custom fs without lstat still tells a directory from a file', async () => {
	const withLstat = createVirtualFs();
	const withoutLstat = {...withLstat, lstat: undefined, lstatSync: undefined};
	const options = {
		cwd: '/virtual',
		gitignore: true,
		fs: withoutLstat,
		onlyFiles: false,
	};
	const expected = ['a.js', 'src', 'src/c.js', 'src/deep', 'src/deep/d.js'];
	const results = async run => {
		const result = await run;
		return result.sort();
	};

	assert.deepStrictEqual([...globbySync('**', options)].sort(), expected);
	assert.deepStrictEqual(await results(globby('**', options)), expected);
	assert.deepStrictEqual(await results(globbyStream('**', options).toArray()), expected);
});

test('async searches exclude directory contents without synchronous directory expansion', async () => {
	const cwd = createFixture();
	const options = {
		cwd,
		ignore: ['src'],
		fs: {
			...fs,
			statSync() {
				throw new Error('Synchronous stat is unavailable');
			},
		},
	};

	assert.deepStrictEqual(await globby('src/**/*.js', options), []);
	assert.deepStrictEqual(await globbyStream('src/**/*.js', options).toArray(), []);
});
