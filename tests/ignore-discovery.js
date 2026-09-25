import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {temporaryDirectory} from 'tempy';
import {
	convertPathToPattern,
	globby,
	globbySync,
	globbyStream,
	isGitIgnored,
	isGitIgnoredSync,
} from '../index.js';
import {
	createCountingFs,
	createTemporaryGitRepository,
	runGlobby,
	writeFile,
} from './_utilities.js';

for (const [name, search] of [
	['async', globby],
	['sync', globbySync],
	['stream', (patterns, options) => globbyStream(patterns, options).toArray()],
]) {
	test(`${name}: a rescan reads only newly discovered ignore files`, async t => {
		const cwd = createTemporaryGitRepository();
		t.after(() => {
			fs.rmSync(cwd, {recursive: true, force: true});
		});
		writeFile(path.join(cwd, '.gitignore'), 'sub/deep/\n');
		writeFile(path.join(cwd, 'sub/.gitignore'), '!deep\n');
		writeFile(path.join(cwd, 'sub/deep/.gitignore'), '*.log\n');
		writeFile(path.join(cwd, 'sub/deep/drop.log'));
		writeFile(path.join(cwd, 'sub/deep/keep.js'));
		writeFile(path.join(cwd, 'sub/keep.txt'));
		const {fs: customFs, getReadCount} = createCountingFs();

		const result = await search('**/*', {cwd, gitignore: true, fs: customFs});
		assert.deepStrictEqual(result.sort(), ['sub/deep/keep.js', 'sub/keep.txt']);
		for (const file of ['.gitignore', 'sub/.gitignore', 'sub/deep/.gitignore']) {
			assert.equal(getReadCount(path.join(cwd, file)), 1, file);
		}
	});
}

for (const {directory, matchingOptions} of [
	{directory: 'nested/deep/more', matchingOptions: {}},
	{directory: '{a/b,c/d,e/f,g/h}/src', matchingOptions: {braceExpansion: false}},
]) {
	test(`finite depth reads ignore files beside explicit static targets in ${directory}`, async t => {
		const cwd = createTemporaryGitRepository();
		t.after(() => {
			fs.rmSync(cwd, {recursive: true, force: true});
		});
		writeFile(path.join(cwd, 'keep.js'));
		writeFile(path.join(cwd, directory, '.gitignore'), 'drop.js\n');
		writeFile(path.join(cwd, directory, 'drop.js'));
		const patterns = ['keep.js', `${directory}/drop.js`];
		const options = {
			cwd, gitignore: true, deep: 0, expandDirectories: false, ...matchingOptions,
		};

		for (const search of [globby, globbySync, (searchPatterns, searchOptions) => globbyStream(searchPatterns, searchOptions).toArray()]) {
			// eslint-disable-next-line no-await-in-loop
			const unfiltered = await search(patterns, {...options, gitignore: false});
			assert.deepStrictEqual(unfiltered.sort(), [...patterns].sort());
			// eslint-disable-next-line no-await-in-loop
			assert.deepStrictEqual(await search(patterns, options), ['keep.js']);
		}
	});
}

test('finite depth reads ignore files for dynamic tasks separated by a negation', async t => {
	const cwd = createTemporaryGitRepository();
	t.after(() => {
		fs.rmSync(cwd, {recursive: true, force: true});
	});
	writeFile(path.join(cwd, 'keep.js'));
	writeFile(path.join(cwd, 'nested/deep/more/levels/.gitignore'), 'drop.js\n');
	writeFile(path.join(cwd, 'nested/deep/more/levels/drop.js'));
	writeFile(path.join(cwd, 'nested/deep/more/levels/keep.js'));
	const patterns = ['*.js', '!missing', 'nested/deep/more/levels/*.js'];
	const options = {cwd, deep: 1, expandDirectories: false};

	for (const search of [globby, globbySync, (searchPatterns, searchOptions) => globbyStream(searchPatterns, searchOptions).toArray()]) {
		// eslint-disable-next-line no-await-in-loop
		const unfiltered = await search(patterns, options);
		assert.deepStrictEqual(unfiltered.sort(), ['keep.js', 'nested/deep/more/levels/drop.js', 'nested/deep/more/levels/keep.js']);
		// eslint-disable-next-line no-await-in-loop
		const filtered = await search(patterns, {...options, gitignore: true});
		assert.deepStrictEqual(filtered.sort(), ['keep.js', 'nested/deep/more/levels/keep.js']);
	}
});

test('finite depth reads nested ignore files when a search starts above the cwd', async () => {
	const root = createTemporaryGitRepository();
	const cwd = path.join(root, 'project');
	const directory = path.join(cwd, 'nested');
	writeFile(path.join(directory, '.gitignore'), 'drop.js\n');
	writeFile(path.join(directory, 'drop.js'));
	writeFile(path.join(directory, 'keep.js'));

	assert.deepStrictEqual(await runGlobby('../**/*.js', {cwd, gitignore: true, deep: 3}), ['../project/nested/keep.js']);
});

test('finite depth counts from the search base of an ignore-file pattern outside cwd', async () => {
	const root = createTemporaryGitRepository();
	const cwd = path.join(root, 'app');
	const directory = path.join(root, 'vendor/lib/deep');
	fs.mkdirSync(cwd);
	writeFile(path.join(directory, '.ignore'), 'drop.js\n');
	writeFile(path.join(directory, 'drop.js'));
	writeFile(path.join(directory, 'keep.js'));

	assert.deepStrictEqual(await runGlobby('../vendor/lib/deep/*.js', {cwd, deep: 1, ignoreFiles: '../vendor/**/.ignore'}), ['../vendor/lib/deep/keep.js']);
});

test('finite depth reads ignore files beside an absolute glob through an alias', {skip: path.sep !== '/'}, async () => {
	const root = temporaryDirectory();
	const cwd = path.join(root, 'app');
	const directory = path.join(cwd, 'nested');
	const alias = path.join(root, 'alias');
	writeFile(path.join(directory, '.gitignore'), 'drop.js\n');
	writeFile(path.join(directory, 'drop.js'));
	writeFile(path.join(directory, 'keep.js'));
	fs.mkdirSync(path.join(cwd, '.git'));
	fs.symlinkSync(cwd, alias);

	assert.deepStrictEqual(await runGlobby(`${alias}/nested/*.js`, {cwd, gitignore: true, deep: 1}), [`${alias}/nested/keep.js`]);
});

test('finite depth reads ignore files when the result base uses a different case', async t => {
	const cwd = temporaryDirectory();
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	writeFile(path.join(cwd, '.git/config'), '[core]\nignoreCase = true\n');
	writeFile(path.join(cwd, 'src/.gitignore'), 'drop.js\n');
	writeFile(path.join(cwd, 'src/drop.js'));
	writeFile(path.join(cwd, 'src/keep.js'));
	if (!fs.existsSync(path.join(cwd, 'SRC'))) {
		t.skip('Requires a case-insensitive filesystem');
		return;
	}

	assert.deepStrictEqual(await runGlobby('SRC/*.js', {cwd, gitignore: true, deep: 1}), ['SRC/keep.js']);
});

test('finite depth handles large static target lists', () => {
	const cwd = createTemporaryGitRepository();
	try {
		const filePath = path.join(cwd, 'keep.js');
		writeFile(filePath);
		writeFile(path.join(cwd, '.gitignore'), 'missing.js\n');
		const fileStats = fs.lstatSync(filePath);
		const customFs = {
			lstatSync(value, ...arguments_) {
				return value === filePath ? fileStats : fs.lstatSync(value, ...arguments_);
			},
		};
		const patterns = Array.from({length: 200_000}, () => 'keep.js');
		assert.deepStrictEqual(globbySync(patterns, {
			cwd, gitignore: true, deep: 0, braceExpansion: false, expandDirectories: false, fs: customFs,
		}), ['keep.js']);
	} finally {
		fs.rmSync(cwd, {recursive: true, force: true});
	}
});

for (const [name, rules] of [['empty', ''], ['negation-only', '!keep.js\n!src/\n']]) {
	test(`${name} ignore rules preserve overlapping results in every result mode`, async t => {
		const cwd = createTemporaryGitRepository();
		t.after(() => {
			fs.rmSync(cwd, {recursive: true, force: true});
		});
		writeFile(path.join(cwd, '.gitignore'), rules);
		writeFile(path.join(cwd, 'keep.js'));
		writeFile(path.join(cwd, 'src/keep.js'));
		writeFile(path.join(cwd, 'src/.gitignore'), rules);
		const patterns = ['src/keep.js', '!missing', '**/*.js', '!missing-again', './src/keep.js'];

		for (const gitignore of [false, true]) {
			for (const resultOptions of [{}, {objectMode: true}, {stats: true}]) {
				const options = {
					cwd, gitignore, expandDirectories: false, ...resultOptions,
				};
				// eslint-disable-next-line no-await-in-loop
				const promised = await globby(patterns, options);
				const synchronous = globbySync(patterns, options);
				// eslint-disable-next-line no-await-in-loop
				const streamed = await globbyStream(patterns, options).toArray();

				for (const result of [promised, synchronous, streamed]) {
					assert.deepStrictEqual(result.map(entry => entry.path ?? entry).sort(), ['keep.js', 'src/keep.js']);
					assert.ok(result.every(entry => typeof entry === (resultOptions.objectMode || resultOptions.stats ? 'object' : 'string')));
					if (resultOptions.stats) {
						assert.ok(result.every(entry => entry.stats.isFile()));
					}
				}

				assert.deepStrictEqual(promised.map(entry => entry.path ?? entry), ['src/keep.js', 'keep.js']);
				assert.deepStrictEqual(synchronous.map(entry => entry.path ?? entry), ['src/keep.js', 'keep.js']);
			}
		}
	});
}

test('escaped exclamation exclusions still filter beside negations', async t => {
	const cwd = createTemporaryGitRepository();
	t.after(() => {
		fs.rmSync(cwd, {recursive: true, force: true});
	});
	writeFile(path.join(cwd, '.gitignore'), '\\!drop.js\n!keep.js\n');
	writeFile(path.join(cwd, 'src/.gitignore'), '!keep.js\n');
	for (const file of ['!drop.js', 'keep.js', 'src/!drop.js', 'src/keep.js']) {
		writeFile(path.join(cwd, file));
	}

	for (const resultOptions of [{}, {objectMode: true}, {stats: true}]) {
		// eslint-disable-next-line no-await-in-loop
		const result = await runGlobby('**/*.js', {cwd, gitignore: true, ...resultOptions});
		assert.deepStrictEqual(result.map(entry => entry.path ?? entry).sort(), ['keep.js', 'src/keep.js']);
	}
});

test('async filtering honors a context-dependent promises.lstat', async t => {
	const cwd = createTemporaryGitRepository();
	t.after(() => {
		fs.rmSync(cwd, {recursive: true, force: true});
	});
	writeFile(path.join(cwd, '.gitignore'), 'build/\n');
	writeFile(path.join(cwd, 'build/file.js'));
	writeFile(path.join(cwd, 'keep.js'));
	const checkedPaths = new Set();
	const promises = {
		async lstat(filePath) {
			assert.equal(this, promises);
			checkedPaths.add(path.resolve(filePath));
			return fs.promises.lstat(filePath);
		},
	};
	const options = {
		cwd, ignoreFiles: '.gitignore', expandDirectories: false, onlyFiles: false, fs: {promises},
	};
	assert.deepStrictEqual(await globby('**/*', options), ['keep.js']);
	assert.deepStrictEqual(await globbyStream('**/*', options).toArray(), ['keep.js']);
	assert.ok(checkedPaths.has(path.join(cwd, 'build')));
});

for (const [name, createPredicate] of [['async', isGitIgnored], ['sync', isGitIgnoredSync]]) {
	test(`${name}: ignore rules are refreshed between calls and existing predicates remain snapshots`, async t => {
		const cwd = createTemporaryGitRepository();
		t.after(() => {
			fs.rmSync(cwd, {recursive: true, force: true});
		});
		const ignoreFile = path.join(cwd, '.gitignore');
		writeFile(ignoreFile, 'first.js\n');
		const first = await createPredicate({cwd});
		writeFile(ignoreFile, 'second.js\n');
		const second = await createPredicate({cwd});

		assert.equal(first('first.js'), true);
		assert.equal(first('second.js'), false);
		assert.equal(second('first.js'), false);
		assert.equal(second('second.js'), true);
	});
}

for (const {name, options, customRules, exactMatch, absolute} of [
	{name: 'disabled globstar with a subtree exclusion', options: {globstar: false, ignore: 'vendor/**'}},
	{name: 'disabled globstar with an expanded directory exclusion', options: {globstar: false, ignore: 'vendor'}},
	{name: 'disabled globstar with a recursive prefix', options: {globstar: false, ignore: '**/vendor/**'}},
	{name: 'disabled globstar with a shallow static target', options: {globstar: false, ignore: 'vendor/**', deep: 0}, exactMatch: true},
	{name: 'disabled globstar with shallow custom ignore discovery', options: {globstar: false, ignore: 'vendor/**', deep: 1}, customRules: true},
	{name: 'disabled globstar with a custom ignore pattern', options: {globstar: false, ignore: 'vendor/**'}, customRules: true},
	{name: 'disabled brace expansion with a subtree exclusion', options: {braceExpansion: false, ignore: '{vendor,output}/**'}},
	{name: 'disabled brace expansion with a literal directory expansion', options: {braceExpansion: false, ignore: '{vendor,output}'}},
	{name: 'disabled brace and directory expansion with custom rules', options: {braceExpansion: false, ignore: '{vendor,output}/**', expandDirectories: false}, customRules: true},
	{name: 'disabled brace expansion with an absolute subtree exclusion', options: {braceExpansion: false}, absolute: true},
	{name: 'disabled extglob with a grouped directory exclusion', options: {extglob: false, ignore: '@(vendor|output)/sub/**'}},
]) {
	test(`discovery keeps applicable ignore files with ${name}`, async t => {
		const cwd = createTemporaryGitRepository();
		t.after(() => {
			fs.rmSync(cwd, {recursive: true, force: true});
		});
		writeFile(path.join(cwd, 'vendor/.gitignore'), '*.log\n');
		writeFile(path.join(cwd, 'vendor/sub', customRules ? '.customignore' : '.gitignore'), 'drop.js\n');
		writeFile(path.join(cwd, 'vendor/sub/drop.js'));
		writeFile(path.join(cwd, 'vendor/sub/keep.js'));
		writeFile(path.join(cwd, '{vendor,output}/sub/other.js'));
		const {fs: customFs, getReadCount} = createCountingFs();
		const ignore = absolute ? `${convertPathToPattern(cwd)}/{vendor,output}/**` : options.ignore;
		const patterns = exactMatch ? ['vendor/sub/drop.js', 'vendor/sub/keep.js'] : 'vendor/sub/*.js';
		const result = await runGlobby(patterns, {
			...options,
			cwd,
			fs: customFs,
			ignore,
			gitignore: !customRules,
			ignoreFiles: customRules ? '**/.customignore' : undefined,
		});

		assert.deepStrictEqual(result, ['vendor/sub/keep.js']);
		const source = path.join(cwd, 'vendor/sub', customRules ? '.customignore' : '.gitignore');
		assert.ok(getReadCount(source) >= 3);
	});
}

test('disabling result globstar still discovers recursive Git and custom ignore rules', async t => {
	const cwd = createTemporaryGitRepository();
	t.after(() => {
		fs.rmSync(cwd, {recursive: true, force: true});
	});
	writeFile(path.join(cwd, 'vendor/module/.gitignore'), '**/drop.js\n');
	writeFile(path.join(cwd, 'vendor/module/sub/.customignore'), 'skip.js\n');
	writeFile(path.join(cwd, 'vendor/module/sub/drop.js'));
	writeFile(path.join(cwd, 'vendor/module/sub/skip.js'));
	writeFile(path.join(cwd, 'vendor/module/sub/keep.js'));

	assert.deepStrictEqual(await runGlobby('vendor/module/sub/*.js', {
		cwd, gitignore: true, ignoreFiles: '**/.customignore', globstar: false, ignore: 'vendor/**',
	}), ['vendor/module/sub/keep.js']);
});

test('disabling result brace expansion still expands ignore-file discovery patterns', async t => {
	const cwd = createTemporaryGitRepository();
	t.after(() => {
		fs.rmSync(cwd, {recursive: true, force: true});
	});
	writeFile(path.join(cwd, 'vendor/sub/.firstignore'), 'first.js\n');
	writeFile(path.join(cwd, 'vendor/sub/.secondignore'), 'second.js\n');
	for (const name of ['first', 'second', 'keep']) {
		writeFile(path.join(cwd, `vendor/sub/${name}.js`));
	}

	assert.deepStrictEqual(await runGlobby('vendor/sub/*.js', {
		cwd, braceExpansion: false, ignoreFiles: '**/.{firstignore,secondignore}', ignore: '{vendor,output}/**',
	}), ['vendor/sub/keep.js']);
});

for (const {name, ignore, baseNameMatch} of [
	{name: 'a bare basename exclusion', ignore: 'vendor', baseNameMatch: true},
	{name: 'a brace alternative that expands to a basename exclusion', ignore: '{vendor,other/deep}', baseNameMatch: true},
	{name: 'an exclusion that becomes a globstar after brace expansion', ignore: '{*,*}*/vendor'},
]) {
	test(`${name} preserves ignore files when globstar is disabled`, async t => {
		const cwd = createTemporaryGitRepository();
		t.after(() => {
			fs.rmSync(cwd, {recursive: true, force: true});
		});
		writeFile(path.join(cwd, 'vendor/sub/.gitignore'), 'drop.js\n');
		writeFile(path.join(cwd, 'vendor/sub/drop.js'));
		writeFile(path.join(cwd, 'vendor/sub/keep.js'));

		assert.deepStrictEqual(await runGlobby('**/*/*.js', {
			cwd,
			gitignore: true,
			baseNameMatch,
			globstar: false,
			expandDirectories: false,
			ignore,
		}), ['vendor/sub/keep.js']);
	});
}

for (const {name, ignore, baseNameMatch} of [
	{name: 'a brace-expanded subtree exclusion', ignore: '{vendor,output}/**'},
	{name: 'a basename exclusion with globstar enabled', ignore: 'vendor', baseNameMatch: true},
]) {
	test(`${name} still skips nested ignore files`, async t => {
		const cwd = createTemporaryGitRepository();
		t.after(() => {
			fs.rmSync(cwd, {recursive: true, force: true});
		});
		const ignoreFile = path.join(cwd, 'vendor/sub/.gitignore');
		writeFile(ignoreFile, '*.js\n');
		writeFile(path.join(cwd, 'vendor/sub/drop.js'));
		writeFile(path.join(cwd, 'keep.js'));
		const {fs: customFs, getReadCount} = createCountingFs();

		assert.deepStrictEqual(await runGlobby('**/*.js', {
			cwd, gitignore: true, ignore, baseNameMatch, fs: customFs,
		}), ['keep.js']);
		assert.equal(getReadCount(ignoreFile), 0);
	});
}
