import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {temporaryDirectory} from 'tempy';
import {
	globby,
	globbySync,
	isGitIgnored,
	isIgnoredByIgnoreFiles,
	isIgnoredByIgnoreFilesSync,
} from '../index.js';
import {convertIgnorePatternsForIgnoreFileSearch} from '../utilities.js';
import {
	createGlobalGitignoreConfig,
	createTemporaryGitRepository,
	runGlobby,
	setGitConfigGlobal,
} from './_utilities.js';

// Forwarding `ignore` to the search that looks for the ignore files disabled the `gitignore` option outright. See https://github.com/sindresorhus/globby/issues/281
test('the `ignore` option does not hide the ignore files it globs for', async () => {
	for (const ignore of ['**/.gi*', '.gitignore', '**/.gitignore', '**/*ignore', '{**/.gitignore,dist}', '**/{.gitignore,foo}', '**/+(.gitignore)']) {
		const cwd = createTemporaryGitRepository();
		fs.writeFileSync(path.join(cwd, '.gitignore'), 'ignored.js\n');
		fs.writeFileSync(path.join(cwd, 'ignored.js'), '');
		fs.writeFileSync(path.join(cwd, 'kept.js'), '');

		// eslint-disable-next-line no-await-in-loop
		const result = await runGlobby('**/*', {cwd, gitignore: true, ignore});
		assert.deepStrictEqual(result, ['kept.js'], `\`ignore: ${ignore}\` should not disable the \`gitignore\` option`);
	}
});

test('the `ignore` option does not hide nested ignore files', async () => {
	const cwd = createTemporaryGitRepository();
	fs.mkdirSync(path.join(cwd, 'nested'));
	fs.writeFileSync(path.join(cwd, 'nested/.gitignore'), 'ignored.js\n');
	fs.writeFileSync(path.join(cwd, 'nested/ignored.js'), '');
	fs.writeFileSync(path.join(cwd, 'nested/kept.js'), '');

	const result = await runGlobby('**/*', {cwd, gitignore: true, ignore: '**/.gi*'});

	assert.deepStrictEqual(result, ['nested/kept.js']);
});

test('result exclusions do not hide ignore files with multibyte names', async t => {
	const cwd = temporaryDirectory();
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	fs.writeFileSync(path.join(cwd, 'é.rules'), 'ignored.js\n');
	fs.writeFileSync(path.join(cwd, 'ignored.js'), '');
	fs.writeFileSync(path.join(cwd, 'kept.js'), '');

	const results = await runGlobby('**/*.js', {cwd, ignoreFiles: '?.rules', ignore: 'é.rules'});
	assert.deepStrictEqual(results, ['kept.js']);
});

// A negated pattern in the `ignore` option says what is not to be excluded, so there is nothing in it to expand: `expandDirectories` widens `build/` to `build/**` so that the files inside a directory go with it, and widening a pattern that re-includes one leaves the negation in front of everything the directory holds, which excludes it instead. An `ignore` list of nothing but negations excluded the directory it named, and only `globby()` did so, where `globbySync()` left the pattern as it was.
test('a negated pattern in the `ignore` option is not expanded into a directory', async () => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'build'));
	fs.mkdirSync(path.join(cwd, 'build/deep'), {recursive: true});
	fs.mkdirSync(path.join(cwd, 'src'), {recursive: true});
	fs.writeFileSync(path.join(cwd, 'build/out.js'), '');
	fs.writeFileSync(path.join(cwd, 'build/deep/nested.js'), '');
	fs.writeFileSync(path.join(cwd, 'src/a.js'), '');

	for (const ignore of [['!build/'], ['!/build/'], ['!build/**/'], ['!*(a)']]) {
		// eslint-disable-next-line no-await-in-loop
		const result = await runGlobby('**/*', {cwd, ignore});
		assert.deepStrictEqual(result.sort(), ['build/deep/nested.js', 'build/out.js', 'src/a.js'], `\`ignore: ${JSON.stringify(ignore)}\` should exclude nothing`);
	}
});

// A leading `!` names something that is not to be excluded, and fast-glob reads the sign in its own `ignore` option as the exclusion of what follows, so `!keep.js` dropped the file it named. The option cannot re-include anything, since the search excludes before the results reach globby, so a negated entry excludes nothing and the entries beside it decide.
test('a negated pattern in the `ignore` option excludes nothing, whatever it names', async () => {
	const cwd = temporaryDirectory();
	fs.writeFileSync(path.join(cwd, 'keep.js'), '');
	fs.writeFileSync(path.join(cwd, 'drop.js'), '');
	fs.mkdirSync(path.join(cwd, 'sub'));
	fs.writeFileSync(path.join(cwd, 'sub', 'keep.js'), '');

	const everything = ['drop.js', 'keep.js', 'sub/keep.js'];
	for (const ignore of [['!keep.js'], ['!**/keep.js'], ['!sub/keep.js'], ['!*']]) {
		// eslint-disable-next-line no-await-in-loop
		const result = await runGlobby('**', {cwd, ignore});
		assert.deepStrictEqual(result.sort(), everything, JSON.stringify(ignore));
	}

	// The entries beside it still decide: nothing re-includes the file the sign names.
	const besideTheSign = await runGlobby('**', {cwd, ignore: ['*.js', '!keep.js']});
	assert.deepStrictEqual(besideTheSign.sort(), ['sub/keep.js']);

	// An extglob that opens with the sign is no negation, and it still names what it says.
	const extglob = await runGlobby('**', {cwd, ignore: ['!(drop).js']});
	assert.deepStrictEqual(extglob.sort(), ['drop.js', 'sub/keep.js']);

	// The `ignore` option of the predicates names what is not excluded from the search for ignore files either.
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'keep.js\n');
	const isIgnored = isIgnoredByIgnoreFilesSync('**/.gitignore', {cwd, ignore: ['!**/.gitignore']});
	assert.strictEqual(isIgnored('keep.js'), true);
});

test('the `ignore` option does not hide the files found by `ignoreFiles`', async () => {
	const cwd = temporaryDirectory();
	fs.writeFileSync(path.join(cwd, '.eslintignore'), 'ignored.js\n');
	fs.writeFileSync(path.join(cwd, 'ignored.js'), '');
	fs.writeFileSync(path.join(cwd, 'kept.js'), '');

	const result = await runGlobby('**/*', {cwd, ignoreFiles: '**/.eslintignore', ignore: '**/.eslint*'});

	assert.deepStrictEqual(result, ['kept.js']);
});

test('the `ignore` option does not hide files found by an extglob `ignoreFiles` pattern', async () => {
	const cwd = temporaryDirectory();
	fs.writeFileSync(path.join(cwd, '.eslintignore'), 'ignored.js\n');
	fs.writeFileSync(path.join(cwd, 'ignored.js'), '');
	fs.writeFileSync(path.join(cwd, 'kept.js'), '');

	const result = await runGlobby('**/*', {cwd, ignoreFiles: '**/+(.eslintignore|.prettierignore)', ignore: '**/.eslintignore'});

	assert.deepStrictEqual(result, ['kept.js']);
});

test('the `ignore` option does not hide files found by an extglob spanning directories', async () => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'foo'));
	fs.writeFileSync(path.join(cwd, 'foo/.eslintignore'), 'ignored.js\n');
	fs.writeFileSync(path.join(cwd, 'foo/ignored.js'), '');
	fs.writeFileSync(path.join(cwd, 'foo/kept.js'), '');

	const result = await runGlobby('**/*', {cwd, ignoreFiles: '**/+(foo/.eslintignore|bar/.prettierignore)', ignore: '**/.eslintignore'});

	assert.deepStrictEqual(result, ['foo/kept.js']);
});

test('the `ignore` option does not hide an `ignoreFiles` path that has no wildcard', async () => {
	// A path without a wildcard is read without the recursive search, so it reaches the `ignore` option by a route of its own.
	const cwd = temporaryDirectory();
	fs.writeFileSync(path.join(cwd, '.eslintignore'), 'ignored.js\n');
	fs.writeFileSync(path.join(cwd, 'ignored.js'), '');
	fs.writeFileSync(path.join(cwd, 'kept.js'), '');

	const result = await runGlobby('**/*', {cwd, ignoreFiles: '.eslintignore', ignore: '**/.eslintignore'});

	assert.deepStrictEqual(result, ['kept.js']);
});

test('the `ignore` option still hides the ignore files from the results', async () => {
	const cwd = createTemporaryGitRepository();
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'ignored.js\n');
	fs.writeFileSync(path.join(cwd, 'ignored.js'), '');
	fs.writeFileSync(path.join(cwd, 'kept.js'), '');

	// `dot` is what makes the ignore file reachable by `**/*` in the first place, so this is the only way to see that it is the `ignore` option, and not the default, that leaves it out.
	const withoutIgnore = await runGlobby('**/*', {cwd, gitignore: true, dot: true});
	const withIgnore = await runGlobby('**/*', {
		cwd, gitignore: true, dot: true, ignore: '**/.gitignore',
	});

	assert.deepStrictEqual(withoutIgnore.sort(), ['.gitignore', 'kept.js']);
	assert.deepStrictEqual(withIgnore, ['kept.js']);
});

test('the `ignore` option does not hide the ignore files above the cwd', async () => {
	// Ignore files at or above the cwd are located without traversing, so they are matched by a search of their own.
	const repository = createTemporaryGitRepository();
	const cwd = path.join(repository, 'sub');
	fs.mkdirSync(cwd);
	fs.writeFileSync(path.join(repository, '.gitignore'), 'ignored.js\n');
	fs.writeFileSync(path.join(cwd, 'ignored.js'), '');
	fs.writeFileSync(path.join(cwd, 'kept.js'), '');

	const result = await runGlobby('**/*', {cwd, gitignore: true, ignore: '**/.gitignore'});

	assert.deepStrictEqual(result, ['kept.js']);
});

test('the `ignore` option does not hide the ignore files of `gitignore` and `ignoreFiles` at once', async () => {
	const cwd = createTemporaryGitRepository();
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'by-git.js\n');
	fs.writeFileSync(path.join(cwd, '.eslintignore'), 'by-eslint.js\n');
	fs.writeFileSync(path.join(cwd, 'by-git.js'), '');
	fs.writeFileSync(path.join(cwd, 'by-eslint.js'), '');
	fs.writeFileSync(path.join(cwd, 'kept.js'), '');

	const result = await runGlobby('**/*', {
		cwd,
		gitignore: true,
		ignoreFiles: '**/.eslintignore',
		ignore: '**/*ignore',
	});

	assert.deepStrictEqual(result, ['kept.js']);
});

test('the `ignore` option hides none of several `ignoreFiles` when it names one of them', async () => {
	const cwd = temporaryDirectory();
	fs.writeFileSync(path.join(cwd, '.eslintignore'), 'by-eslint.js\n');
	fs.writeFileSync(path.join(cwd, '.prettierignore'), 'by-prettier.js\n');
	fs.writeFileSync(path.join(cwd, 'by-eslint.js'), '');
	fs.writeFileSync(path.join(cwd, 'by-prettier.js'), '');
	fs.writeFileSync(path.join(cwd, 'kept.js'), '');

	// Naming either one has to protect both, so the last of the searched files counts as much as the first.
	for (const ignore of ['**/.eslint*', '**/.prettier*']) {
		// eslint-disable-next-line no-await-in-loop
		const result = await runGlobby('**/*', {
			cwd,
			ignoreFiles: ['**/.eslintignore', '**/.prettierignore'],
			ignore,
		});
		assert.deepStrictEqual(result, ['kept.js'], `\`ignore: ${ignore}\` should hide neither ignore file from the search`);
	}
});

test('the `ignore` option leaves the negations in the ignore files intact', async () => {
	// Negations make the search run a second, unpruned pass, so they reach the ignore file search by a path of their own.
	const cwd = createTemporaryGitRepository();
	fs.writeFileSync(path.join(cwd, '.gitignore'), '*.log\n!important.log\n');
	fs.writeFileSync(path.join(cwd, 'noise.log'), '');
	fs.writeFileSync(path.join(cwd, 'important.log'), '');
	fs.writeFileSync(path.join(cwd, 'kept.js'), '');

	const result = await runGlobby('**/*', {cwd, gitignore: true, ignore: '**/.gitignore'});

	assert.deepStrictEqual(result.sort(), ['important.log', 'kept.js']);
});

test('the `globalGitignore` option is out of reach of the `ignore` option', async t => {
	// The global ignore file is read from the Git config rather than globbed for, so no pattern can hide it.
	const {configFile} = createGlobalGitignoreConfig('ignored.js\n');
	setGitConfigGlobal(t, configFile);
	const cwd = createTemporaryGitRepository();
	fs.writeFileSync(path.join(cwd, 'ignored.js'), '');
	fs.writeFileSync(path.join(cwd, 'kept.js'), '');

	const result = await runGlobby('**/*', {cwd, globalGitignore: true, ignore: ['**/*ignore*', '**/.gitignore_global']});

	assert.deepStrictEqual(result, ['kept.js']);
});

test('the ignore file predicates keep excluding the ignore files their `ignore` option names', async () => {
	// The opposite of the `globby()` contract, and a documented one: there `ignore` says what to leave out of the results, here it says what to leave out of the search.
	const cwd = createTemporaryGitRepository();
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'ignored.js\n');
	fs.writeFileSync(path.join(cwd, '.eslintignore'), 'ignored.js\n');

	assert.ok((await isGitIgnored({cwd}))('ignored.js'));
	assert.ok(!(await isGitIgnored({cwd, ignore: ['**/.gitignore']}))('ignored.js'));

	assert.ok((await isIgnoredByIgnoreFiles('**/.eslintignore', {cwd}))('ignored.js'));
	assert.ok(!(await isIgnoredByIgnoreFiles('**/.eslintignore', {cwd, ignore: ['**/.eslintignore']}))('ignored.js'));
});

test('the `ignore` option may name a directory that holds an ignore file', async () => {
	// Skipping such a directory costs nothing: an ignore file only governs its own directory and below, and none of that reaches the results anyway.
	const cwd = createTemporaryGitRepository();
	fs.mkdirSync(path.join(cwd, 'vendor'));
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'root-ignored.js\n');
	fs.writeFileSync(path.join(cwd, 'vendor/.gitignore'), 'vendor-ignored.js\n');
	fs.writeFileSync(path.join(cwd, 'vendor/vendor-ignored.js'), '');
	fs.writeFileSync(path.join(cwd, 'vendor/vendor-kept.js'), '');
	fs.writeFileSync(path.join(cwd, 'root-ignored.js'), '');
	fs.writeFileSync(path.join(cwd, 'kept.js'), '');

	const result = await runGlobby('**/*', {cwd, gitignore: true, ignore: 'vendor'});

	assert.deepStrictEqual(result, ['kept.js']);
});

test('the `ignore` option does not hide ignore files at any depth', async () => {
	const cwd = createTemporaryGitRepository();
	fs.mkdirSync(path.join(cwd, 'a/b/c'), {recursive: true});
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'root-ignored.js\n');
	fs.writeFileSync(path.join(cwd, 'a/.gitignore'), 'a-ignored.js\n');
	fs.writeFileSync(path.join(cwd, 'a/b/c/.gitignore'), 'c-ignored.js\n');
	fs.writeFileSync(path.join(cwd, 'root-ignored.js'), '');
	fs.writeFileSync(path.join(cwd, 'kept.js'), '');
	fs.writeFileSync(path.join(cwd, 'a/a-ignored.js'), '');
	fs.writeFileSync(path.join(cwd, 'a/kept.js'), '');
	fs.writeFileSync(path.join(cwd, 'a/b/c/c-ignored.js'), '');
	fs.writeFileSync(path.join(cwd, 'a/b/c/kept.js'), '');

	const result = await runGlobby('**/*', {cwd, gitignore: true, ignore: '**/.gi*'});

	assert.deepStrictEqual(result.sort(), ['a/b/c/kept.js', 'a/kept.js', 'kept.js']);
});

test('the `ignore` option leaves the directory rules in the ignore files intact', async () => {
	// A directory rule is what the search turns into a prune pattern, so it is the rule most likely to be lost with the ignore file that declares it.
	const cwd = createTemporaryGitRepository();
	fs.mkdirSync(path.join(cwd, 'build'));
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'build/\n');
	fs.writeFileSync(path.join(cwd, 'build/bundle.js'), '');
	fs.writeFileSync(path.join(cwd, 'kept.js'), '');

	const result = await runGlobby('**/*', {
		cwd, gitignore: true, ignore: '**/.gitignore', onlyFiles: false,
	});

	assert.deepStrictEqual(result, ['kept.js']);
});

test('an absolute `ignore` pattern does not hide the ignore file it names', async () => {
	const cwd = createTemporaryGitRepository();
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'ignored.js\n');
	fs.writeFileSync(path.join(cwd, 'ignored.js'), '');
	fs.writeFileSync(path.join(cwd, 'kept.js'), '');

	const ignore = path.join(cwd, '.gitignore').split(path.sep).join('/');
	const result = await runGlobby('**/*', {cwd, gitignore: true, ignore});

	assert.deepStrictEqual(result, ['kept.js']);
});

test('the `ignore` option is harmless when there is no ignore file to find', async () => {
	const cwd = createTemporaryGitRepository();
	fs.writeFileSync(path.join(cwd, 'a.js'), '');
	fs.writeFileSync(path.join(cwd, 'b.js'), '');

	const result = await runGlobby('**/*', {cwd, gitignore: true, ignore: '**/.gitignore'});

	assert.deepStrictEqual(result.sort(), ['a.js', 'b.js']);
});

// A custom `fs` is the only way to make a directory unreadable here: `@nodelib/fs.scandir` reads `fs.readdir` when it is imported, so patching the module afterwards has no effect on fast-glob.
const createUnreadableDirectoryFs = unreadableDirectory => {
	const isUnreadable = directoryPath => path.resolve(String(directoryPath)) === path.resolve(unreadableDirectory);
	const createError = () => Object.assign(new Error('Permission denied'), {code: 'EACCES'});

	return {
		...fs,
		readdir(directoryPath, options, callback) {
			if (isUnreadable(directoryPath)) {
				queueMicrotask(() => callback(createError()));
				return;
			}

			// eslint-disable-next-line n/prefer-promises/fs -- fast-glob calls the callback style.
			fs.readdir(directoryPath, options, callback);
		},
		readdirSync(directoryPath, options) {
			if (isUnreadable(directoryPath)) {
				throw createError();
			}

			return fs.readdirSync(directoryPath, options);
		},
	};
};

// Records every directory read, so a test can show that a directory was never walked rather than only that walking it would have failed.
const createRecordingFs = visitedDirectories => ({
	...fs,
	readdir(directoryPath, options, callback) {
		visitedDirectories.push(path.resolve(String(directoryPath)));
		// eslint-disable-next-line n/prefer-promises/fs -- fast-glob calls the callback style.
		fs.readdir(directoryPath, options, callback);
	},
	readdirSync(directoryPath, options) {
		visitedDirectories.push(path.resolve(String(directoryPath)));
		return fs.readdirSync(directoryPath, options);
	},
});

test('the `ignore` option still prunes the ignore file search', async () => {
	const cwd = createTemporaryGitRepository();
	fs.mkdirSync(path.join(cwd, 'vendor/deep'), {recursive: true});
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'ignored.js\n');
	fs.writeFileSync(path.join(cwd, 'vendor/deep/vendored.js'), '');
	fs.writeFileSync(path.join(cwd, 'ignored.js'), '');
	fs.writeFileSync(path.join(cwd, 'kept.js'), '');

	const visitedDirectories = [];
	const result = await runGlobby('**/*', {
		cwd,
		gitignore: true,
		ignore: ['**/.gitignore', 'vendor'],
		fs: createRecordingFs(visitedDirectories),
	});

	// The dropped pattern must not cost the kept one its effect, in either of the two searches or in the glob itself.
	assert.deepStrictEqual(result, ['kept.js']);
	assert.ok(
		visitedDirectories.every(directory => !directory.startsWith(path.join(cwd, 'vendor'))),
		'`vendor` should never be read, by the ignore file search or by the glob',
	);
	assert.ok(visitedDirectories.includes(path.resolve(cwd)), 'the recording `fs` should have been used at all');
});

test('the `ignore` option still keeps the ignore file search out of excluded directories', async () => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'unreadable/inner'), {recursive: true});
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'ignored.js\n');
	fs.writeFileSync(path.join(cwd, 'unreadable/inner/file.js'), '');
	fs.writeFileSync(path.join(cwd, 'ignored.js'), '');
	fs.writeFileSync(path.join(cwd, 'kept.js'), '');

	const fsImplementation = createUnreadableDirectoryFs(path.join(cwd, 'unreadable'));

	// Without the exclusion the search walks into the unreadable directory, which is what the forwarding is for. See https://github.com/sindresorhus/globby/pull/259
	await assert.rejects(globby('**/*', {cwd, gitignore: true, fs: fsImplementation}), {code: 'EACCES'});
	assert.throws(() => globbySync('**/*', {cwd, gitignore: true, fs: fsImplementation}), {code: 'EACCES'});

	// The last one also shows that only the pattern that could name the ignore file is dropped; the other still skips the directory.
	for (const ignore of ['unreadable', 'unreadable/', 'unreadable/**', ['**/.gitignore', 'unreadable']]) {
		// eslint-disable-next-line no-await-in-loop
		const result = await runGlobby('**/*', {
			cwd,
			gitignore: true,
			ignore,
			fs: fsImplementation,
		});
		assert.deepStrictEqual(result, ['kept.js'], `\`ignore: ${ignore}\` should skip the unreadable directory`);
	}
});

// Fast-glob matches a pattern against the entries below the directory its search starts from. With expansion disabled, the directory itself is excluded and the ignore files inside it still apply to the results.
test('ignore option with trailing slashes on directories (issue #160)', async () => {
	const temporaryCwd = temporaryDirectory();
	const ignoreFirst = path.join(temporaryCwd, 'ignore-first');
	const ignoreSecond = path.join(temporaryCwd, 'ignore-second');
	const keepThis = path.join(temporaryCwd, 'keep-this.txt');

	fs.mkdirSync(ignoreFirst);
	fs.mkdirSync(ignoreSecond);
	fs.writeFileSync(path.join(ignoreFirst, 'file.txt'), '', 'utf8');
	fs.writeFileSync(path.join(ignoreSecond, 'file.txt'), '', 'utf8');
	fs.writeFileSync(keepThis, '', 'utf8');

	try {
		// Test with trailing slash on first directory
		const result1 = await runGlobby('**/*', {
			cwd: temporaryCwd,
			ignore: ['ignore-first/', 'ignore-second'],
		});
		assert.ok(result1.every(file => !file.includes('ignore-first')), 'ignore-first/ with trailing slash should be ignored');
		assert.ok(result1.every(file => !file.includes('ignore-second')), 'ignore-second without trailing slash should be ignored');
		assert.ok(result1.includes('keep-this.txt'), 'keep-this.txt should not be ignored');

		// Test with trailing slashes on both directories
		const result2 = await runGlobby('**/*', {
			cwd: temporaryCwd,
			ignore: ['ignore-first/', 'ignore-second/'],
		});
		assert.ok(result2.every(file => !file.includes('ignore-first')), 'ignore-first/ should be ignored');
		assert.ok(result2.every(file => !file.includes('ignore-second')), 'ignore-second/ should be ignored');
		assert.ok(result2.includes('keep-this.txt'), 'keep-this.txt should not be ignored');
	} finally {
		fs.rmSync(temporaryCwd, {recursive: true, force: true});
	}
});

test('a directory in the `ignore` option only expands when requested', async () => {
	const cwd = createTemporaryGitRepository();
	fs.mkdirSync(path.join(cwd, 'sub/inner'), {recursive: true});
	fs.writeFileSync(path.join(cwd, 'sub/.gitignore'), 'secret.txt\n');
	fs.writeFileSync(path.join(cwd, 'sub/secret.txt'), '');
	fs.writeFileSync(path.join(cwd, 'sub/keep.txt'), '');
	fs.writeFileSync(path.join(cwd, 'sub/inner/deep.txt'), '');

	for (const expandDirectories of [true, false]) {
		// eslint-disable-next-line no-await-in-loop
		const result = await runGlobby('sub/**', {
			cwd,
			gitignore: true,
			ignore: ['sub'],
			expandDirectories,
		});
		assert.deepStrictEqual(result, expandDirectories ? [] : ['sub/keep.txt', 'sub/inner/deep.txt']);
	}

	// A directory further down excludes only itself, and the rules beside it still apply.
	for (const expandDirectories of [true, false]) {
		// eslint-disable-next-line no-await-in-loop
		const result = await runGlobby('sub/**', {
			cwd,
			gitignore: true,
			ignore: ['sub/inner'],
			expandDirectories,
		});
		assert.deepStrictEqual(result, ['sub/keep.txt'], `\`ignore: ['sub/inner']\` with expandDirectories: ${expandDirectories}`);
	}
});

test('an extglob `ignoreFiles` pattern keeps unrelated directories excluded', async () => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'unreadable'));
	fs.writeFileSync(path.join(cwd, '.eslintignore'), 'ignored.js\n');
	fs.writeFileSync(path.join(cwd, 'ignored.js'), '');
	fs.writeFileSync(path.join(cwd, 'kept.js'), '');

	const result = await runGlobby('**/*', {
		cwd,
		ignoreFiles: '**/+(.eslintignore|.prettierignore)',
		ignore: ['**/.eslintignore', 'unreadable'],
		fs: createUnreadableDirectoryFs(path.join(cwd, 'unreadable')),
	});

	assert.deepStrictEqual(result, ['kept.js']);
});

// An ignore file that sits beside the cwd, or in a directory of its own, governs nothing in the cwd: its rules are anchored to the directory it lives in, which lies outside. The prune built from a rule that names no path of its own reached every depth of the cwd anyway, and skipped a directory the filter would have kept.
test('an ignore file beside the cwd governs nothing in it', async () => {
	const parent = temporaryDirectory();
	const sibling = path.join(parent, 'side');
	const cwd = path.join(parent, 'work');
	fs.mkdirSync(path.join(sibling, 'dist'), {recursive: true});
	fs.mkdirSync(path.join(cwd, 'dist'), {recursive: true});
	fs.mkdirSync(path.join(cwd, 'sub'), {recursive: true});
	fs.writeFileSync(path.join(sibling, '.gitignore'), 'dist\n*.js\n');
	fs.writeFileSync(path.join(sibling, 'dist', 'side.js'), '');
	fs.writeFileSync(path.join(cwd, 'dist', 'keep.js'), '');
	fs.writeFileSync(path.join(cwd, 'sub', 'nested.js'), '');

	const expected = ['dist/keep.js', 'sub/nested.js'];
	const relative = await runGlobby('**', {cwd, ignoreFiles: ['../side/.gitignore']});
	assert.deepStrictEqual(relative.sort(), expected);

	// The same file reached by an absolute path names the same rules and governs just as little.
	const absolute = await runGlobby('**', {cwd, ignoreFiles: [path.join(sibling, '.gitignore')]});
	assert.deepStrictEqual(absolute.sort(), expected);
});

test('`suppressErrors` still covers what the dropped `ignore` patterns no longer skip', async () => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'unreadable'), {recursive: true});
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'ignored.js\n');
	fs.writeFileSync(path.join(cwd, 'ignored.js'), '');
	fs.writeFileSync(path.join(cwd, 'kept.js'), '');

	// `**/.gitignore` is dropped, so the search walks into the unreadable directory again. That is the documented way out.
	const result = await runGlobby('**/*', {
		cwd,
		gitignore: true,
		ignore: '**/.gitignore',
		fs: createUnreadableDirectoryFs(path.join(cwd, 'unreadable')),
		suppressErrors: true,
	});

	assert.deepStrictEqual(result, ['kept.js']);
});

// A negated search pattern is how a caller says which ignore files are not to be read, and it is the only way: with `!vendor/**` beside `**/.gitignore` the ignore file in `vendor` is not read, so the files it would have excluded are kept. The order the two are given in does not change that, since the files are read in the order of the search rather than of the list.
test('a negated search pattern keeps the ignore file it names unread', async () => {
	const createFixture = () => {
		const cwd = temporaryDirectory();
		fs.mkdirSync(path.join(cwd, 'vendor'), {recursive: true});
		fs.mkdirSync(path.join(cwd, 'src'), {recursive: true});
		fs.writeFileSync(path.join(cwd, '.gitignore'), '*.log\n', 'utf8');
		fs.writeFileSync(path.join(cwd, 'vendor', '.gitignore'), 'drop.js\n', 'utf8');
		fs.writeFileSync(path.join(cwd, 'vendor', 'drop.js'), '', 'utf8');
		fs.writeFileSync(path.join(cwd, 'vendor', 'keep.js'), '', 'utf8');
		fs.writeFileSync(path.join(cwd, 'src', 'a.js'), '', 'utf8');
		fs.writeFileSync(path.join(cwd, 'src', 'a.log'), '', 'utf8');
		return cwd;
	};

	const read = async ignoreFiles => {
		const cwd = createFixture();
		const options = {cwd, ignoreFiles};
		const predicate = await isIgnoredByIgnoreFiles(ignoreFiles, options);
		const files = await runGlobby('**/*', options);
		return {
			files: files.sort(),
			vendor: predicate(path.join(cwd, 'vendor', 'drop.js')),
			src: predicate(path.join(cwd, 'src', 'a.log')),
		};
	};

	const all = await read(['**/.gitignore']);
	assert.deepStrictEqual(all, {files: ['src/a.js', 'vendor/keep.js'], vendor: true, src: true});

	for (const ignoreFiles of [['**/.gitignore', '!vendor/**'], ['**/.gitignore', '!**/vendor/**']]) {
		// eslint-disable-next-line no-await-in-loop
		const withoutVendor = await read(ignoreFiles);
		assert.deepStrictEqual(withoutVendor, {files: ['src/a.js', 'vendor/drop.js', 'vendor/keep.js'], vendor: false, src: true});
	}
});

test('convertIgnorePatternsForIgnoreFileSearch drops only the patterns that could name an ignore file', () => {
	const searchPatterns = ['**/.gitignore'];
	const convert = ignorePatterns => convertIgnorePatternsForIgnoreFileSearch(ignorePatterns, searchPatterns);

	// Patterns that name a directory are kept, so that directory is still skipped while searching.
	assert.deepStrictEqual(convert(['testdir']), ['testdir']);
	assert.deepStrictEqual(convert(['testdir/']), ['testdir/']);
	assert.deepStrictEqual(convert(['**/dist']), ['**/dist']);
	assert.deepStrictEqual(convert(['**/node_modules/**']), ['**/node_modules/**']);
	assert.deepStrictEqual(convert(['**/*.tmp']), ['**/*.tmp']);

	// A pattern that steps out of the cwd names nothing the search walks below it, and could name an ignore file above it, so it is dropped.
	assert.deepStrictEqual(convert(['../build']), []);

	// Patterns that could name the ignore file itself are dropped, wherever the name sits and whatever trails it.
	assert.deepStrictEqual(convert(['.gitignore']), []);
	assert.deepStrictEqual(convert(['**/.gitignore']), []);
	assert.deepStrictEqual(convert(['**/.gi*']), []);
	assert.deepStrictEqual(convert(['src/*']), []);
	assert.deepStrictEqual(convert(['**']), []);
	assert.deepStrictEqual(convert(['/']), []);
	assert.deepStrictEqual(convert(['a/b/.gitignore']), []);
	assert.deepStrictEqual(convert(['**/.gitignore/']), []);
	assert.deepStrictEqual(convert(['**/.gitignore/**']), []);
	assert.deepStrictEqual(convert(['dist/**/*']), []);
	assert.deepStrictEqual(convert(['a/b/dist']), ['a/b/dist']);

	// The comparison ignores case, which is what `caseSensitiveMatch: false` needs and costs nothing otherwise.
	assert.deepStrictEqual(convert(['**/.GITIGNORE']), []);

	// Extglobs are micromatch syntax the name comparison cannot read, so they are dropped on sight.
	assert.deepStrictEqual(convert(['**/+(.gitignore)']), []);
	assert.deepStrictEqual(convert(['**/!(dist)']), []);

	// Only the unsafe patterns are dropped; the rest of the array is untouched.
	assert.deepStrictEqual(convert(['**/.gitignore', 'dist', '**/.gi*', '**/node_modules/**']), ['dist', '**/node_modules/**']);

	// Brace groups are expanded before matching, so every alternative counts, on both sides.
	assert.deepStrictEqual(convert(['{**/.gitignore,dist}']), []);
	assert.deepStrictEqual(convert(['**/{.gitignore,foo}']), []);
	assert.deepStrictEqual(convert(['{dist,build}/**']), ['{dist,build}/**']);
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch(['**/.eslintignore'], ['.{eslint,prettier}ignore']), []);

	// Every searched ignore file counts, not just the first one.
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch(['**/.git*'], ['**/.gitignore', '**/.eslintignore']), []);
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch(['**/.eslint*'], ['**/.gitignore', '**/.eslintignore']), []);
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch(['**/dist'], ['**/.gitignore', '**/.eslintignore']), ['**/dist']);

	// Only the ignore files that are actually searched for matter.
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch(['**/.gi*'], ['**/.eslintignore']), ['**/.gi*']);
});

test('convertIgnorePatternsForIgnoreFileSearch reads the shape of the search patterns', () => {
	// Nothing to filter, and nothing to protect.
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch([], ['**/.gitignore']), []);
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch(['**/.gitignore', 'dist'], []), ['**/.gitignore', 'dist']);

	// A search pattern can name the ignore file with a wildcard of its own, as `ignoreFiles` allows.
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch(['**/.eslintignore'], ['**/.*ignore']), []);
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch(['**/.gi*'], ['**/.*ignore']), []);
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch(['**/dist'], ['**/.*ignore']), ['**/dist']);
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch(['**/.eslintignore', 'unreadable'], ['**/+(.eslintignore|.prettierignore)']), ['unreadable']);
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch(['**/.eslintignore', 'unreadable'], ['**/+(foo/.eslintignore|bar/.prettierignore)']), []);

	// Only the name at the end of a search pattern is compared, so where it looks makes no difference.
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch(['**/.gitignore'], ['/outside/the/cwd/.gitignore']), []);
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch(['**/dist'], ['/outside/the/cwd/.gitignore']), ['**/dist']);

	// One search pattern can name several ignore files, and a negated one still says which name to protect.
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch(['**/.gitignore'], ['.{git,eslint}ignore']), []);
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch(['**/.eslintignore'], ['.{git,eslint}ignore']), []);
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch(['**/dist'], ['.{git,eslint}ignore']), ['**/dist']);
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch(['**/.gitignore'], ['!**/.gitignore']), []);
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch(['**/dist'], ['!**/.gitignore']), ['**/dist']);
});

test('convertIgnorePatternsForIgnoreFileSearch reads where the pattern points', () => {
	const convert = ignorePatterns => convertIgnorePatternsForIgnoreFileSearch(ignorePatterns, ['**/.gitignore']);

	// A prefix says where to look, never what to name, so it changes nothing on its own.
	assert.deepStrictEqual(convert(['./.gitignore']), []);
	assert.deepStrictEqual(convert(['../.gitignore']), []);
	assert.deepStrictEqual(convert(['/abs/path/.gitignore']), []);
	assert.deepStrictEqual(convert(['./dist']), ['./dist']);
	assert.deepStrictEqual(convert(['/abs/path/dist']), ['/abs/path/dist']);

	// A name the ignore file is only a prefix of is still a possible match, since the rest can be a wildcard.
	assert.deepStrictEqual(convert(['**/.gitignore*']), []);

	// Brace ranges expand like brace groups, and neither is a reason on its own to drop a pattern.
	assert.deepStrictEqual(convert(['.gitignore{1..2}']), ['.gitignore{1..2}']);
	assert.deepStrictEqual(convert(['{a..c}/dist']), ['{a..c}/dist']);
	assert.deepStrictEqual(convert(['{**/{.gitignore,x},dist}']), []);

	// Syntax the comparison cannot read is treated as a possible match rather than guessed at.
	assert.deepStrictEqual(convert([String.raw`**/\{a,.gitignore\}`]), []);
	assert.deepStrictEqual(convert(['']), []);
});

test('convertIgnorePatternsForIgnoreFileSearch leaves its input alone', () => {
	const searchPatterns = ['**/.gitignore'];
	const ignorePatterns = ['**/.gitignore', 'dist', '**/node_modules/**'];
	const result = convertIgnorePatternsForIgnoreFileSearch(ignorePatterns, searchPatterns);

	assert.deepStrictEqual(ignorePatterns, ['**/.gitignore', 'dist', '**/node_modules/**'], 'the input array must not be modified');
	assert.deepStrictEqual(result, ['dist', '**/node_modules/**']);

	// Nothing that survives one pass can be dropped by the next, so the ignore file search sees a stable list however often this runs.
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch(result, searchPatterns), result);

	// Duplicates are none of this function's business; dropping them would change what fast-glob is given.
	assert.deepStrictEqual(convertIgnorePatternsForIgnoreFileSearch(['dist', 'dist'], searchPatterns), ['dist', 'dist']);
});

// A cwd reached through a symbolic link is read as the directory behind it, and an ignore file named by an absolute path in the spelling of the link is the same file, so its rules govern the cwd.
test('an absolute ignore file in the spelling of a symlinked cwd applies its rules', async t => {
	const real = temporaryDirectory();
	fs.writeFileSync(path.join(real, '.npmignore'), 'secret.js\n');
	fs.mkdirSync(path.join(real, 'sub'));
	for (const file of ['secret.js', 'keep.js', 'sub/secret.js']) {
		fs.writeFileSync(path.join(real, file), '');
	}

	const cwd = path.join(temporaryDirectory(), 'link');
	fs.symlinkSync(real, cwd);
	t.after(() => {
		fs.unlinkSync(cwd);
	});

	const ignoreFile = path.join(cwd, '.npmignore');
	assert.deepStrictEqual(await runGlobby('**', {cwd, ignoreFiles: ignoreFile}), ['keep.js']);
	assert.ok(isIgnoredByIgnoreFilesSync(ignoreFile, {cwd})(path.join(cwd, 'secret.js')));
});
