import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import {temporaryDirectory} from 'tempy';
import {
	convertPathToPattern,
	globby,
	globbySync,
	globbyStream,
} from '../index.js';
import {runGlobby, setGitConfigGlobal, writeFile} from './_utilities.js';

const fixtureFiles = ['root.js', 'root.txt', 'src/alpha.js', 'src/deep/alpha.js', 'src/deep/readme.md', 'other/alpha.js', 'other/alpha.json'];
const fixtureDirectories = ['src', 'src/deep', 'other', 'empty'];

const createFixture = (files = fixtureFiles) => {
	const directory = temporaryDirectory();
	for (const file of files) {
		writeFile(path.join(directory, file));
	}

	return directory;
};

const toAbsolutePath = (directory, file) => path.join(directory, file).split(path.sep).join('/');

const resultModes = [
	{title: 'strings', options: {}},
	{title: 'entries', options: {objectMode: true}},
	{title: 'stats', options: {stats: true}},
];

const fixtureDirectory = createFixture();
fs.mkdirSync(path.join(fixtureDirectory, 'empty'));
const fixtureRootPattern = convertPathToPattern(fixtureDirectory);

// Each separator negation creates another glob task without removing any fixture path.
const patternCases = [
	{
		title: 'relative then absolute',
		patterns: ['**/*', '!missing', `${fixtureRootPattern}/**/*`],
	},
	{
		title: 'absolute then relative',
		patterns: [`${fixtureRootPattern}/**/*`, '!missing', '**/*'],
	},
	{
		title: 'four alternating tasks',
		patterns: ['**/*', '!missing-one', `${fixtureRootPattern}/**/*`, '!missing-two', './**/*', '!missing-three', `${fixtureRootPattern}/./**/*`],
	},
	{
		title: 'relative path spellings',
		patterns: ['**/*', '!missing', './**/*', '!missing-again', 'src/../**/*'],
	},
	{
		title: 'absolute path spellings',
		patterns: [`${fixtureRootPattern}/**/*`, '!missing', `${fixtureRootPattern}/./**/*`, '!missing-again', `${fixtureRootPattern}/src/../**/*`],
	},
	{
		title: 'literal files beside overlapping globs',
		patterns: ['src/alpha.js', `${fixtureRootPattern}/root.js`, '!missing', '**/*', '!missing-again', `${fixtureRootPattern}/**/*`],
	},
	{
		title: 'brace patterns beside a whole-tree glob',
		patterns: ['{src,other}/**/*', '!missing', `${fixtureRootPattern}/**/*`, '!missing-again', '**/*'],
	},
	{
		title: 'parent segments beside an absolute glob',
		patterns: ['src/../**/*', '!missing', `${fixtureRootPattern}/**/*`],
	},
];

const cwdCases = [
	{title: 'absolute cwd', cwd: fixtureDirectory},
	{title: 'relative cwd', cwd: path.relative(process.cwd(), fixtureDirectory)},
	{title: 'URL cwd', cwd: pathToFileURL(fixtureDirectory)},
];

const entryCases = [
	{title: 'files', options: {}, expected: fixtureFiles},
	{title: 'files and directories', options: {onlyFiles: false}, expected: [...fixtureFiles, ...fixtureDirectories]},
	{title: 'marked files and directories', options: {onlyFiles: false, markDirectories: true}, expected: [...fixtureFiles, ...fixtureDirectories.map(name => `${name}/`)]},
	{title: 'marked directories', options: {onlyDirectories: true, markDirectories: true}, expected: fixtureDirectories.map(name => `${name}/`)},
];

const outputCases = resultModes.flatMap(mode => [false, true].map(unique => ({
	title: `${mode.title}, unique: ${unique}`,
	options: {...mode.options, unique},
})));

for (const patternCase of patternCases) {
	for (const cwdCase of cwdCases) {
		for (const entryCase of entryCases) {
			for (const outputCase of outputCases) {
				test(`absolute deduplication: ${patternCase.title}, ${cwdCase.title}, ${entryCase.title}, ${outputCase.title}`, async () => {
					const expected = entryCase.expected.map(file => toAbsolutePath(fixtureDirectory, file)).sort();
					const result = await runGlobby(patternCase.patterns, {
						cwd: cwdCase.cwd,
						absolute: true,
						...entryCase.options,
						...outputCase.options,
					});

					assert.deepStrictEqual(result.map(entry => entry.path ?? entry).sort(), expected);
					for (const entry of result) {
						assert.strictEqual(typeof entry, outputCase.options.objectMode || outputCase.options.stats ? 'object' : 'string');
						if (typeof entry === 'string') {
							continue;
						}

						const relativePath = path.relative(fixtureDirectory, entry.path).split(path.sep).join('/');
						const isDirectory = fixtureDirectories.includes(relativePath);
						// A static fast-glob entry keeps the pattern in its name.
						assert.strictEqual(path.posix.basename(entry.name), path.posix.basename(relativePath));
						assert.strictEqual(entry.dirent.isDirectory(), isDirectory);
						if (!outputCase.options.stats) {
							continue;
						}

						assert.strictEqual(entry.stats.isDirectory(), isDirectory);
						assert.strictEqual(entry.stats.isFile(), !isDirectory);
					}
				});
			}
		}
	}
}

const unusualNames = ['a space.js', '[brackets].js', '(parentheses).js', '{braces}.js', '!leading-bang.js', 'café.js', '🌈.js', '.hidden.js'];

for (const name of unusualNames) {
	for (const mode of resultModes) {
		test(`absolute deduplication preserves ${JSON.stringify(name)} in ${mode.title}`, async () => {
			const parent = temporaryDirectory();
			const directory = path.join(parent, '[project] (1)');
			writeFile(path.join(directory, name));
			const root = convertPathToPattern(directory);
			const result = await runGlobby(['**/*', '!missing', `${root}/**/*`, '!missing-again', '**/*'], {
				cwd: directory,
				absolute: true,
				dot: true,
				unique: false,
				...mode.options,
			});

			assert.deepStrictEqual(result.map(entry => entry.path ?? entry), [toAbsolutePath(directory, name)]);
		});
	}
}

const filterCases = [
	{
		title: 'ignore option excludes an extension',
		options: {ignore: ['**/*.txt']},
		expected: fixtureFiles.filter(file => file !== 'root.txt'),
	},
	{
		title: 'ignore option excludes repeated basenames',
		options: {ignore: ['**/alpha.js']},
		expected: ['root.js', 'root.txt', 'src/deep/readme.md', 'other/alpha.json'],
	},
	{
		title: 'root gitignore excludes files and directories',
		ignoreFiles: {'.gitignore': '*.txt\nother/\n'},
		options: {gitignore: true},
		expected: ['root.js', 'src/alpha.js', 'src/deep/alpha.js', 'src/deep/readme.md'],
	},
	{
		title: 'nested gitignore stays in its directory',
		ignoreFiles: {'src/.gitignore': 'alpha.js\n'},
		options: {gitignore: true},
		expected: ['root.js', 'root.txt', 'src/deep/readme.md', 'other/alpha.js', 'other/alpha.json'],
	},
	{
		title: 'gitignore character classes filter overlapping results',
		ignoreFiles: {'.gitignore': '[a]*.js\n'},
		options: {gitignore: true},
		expected: ['root.js', 'root.txt', 'src/deep/readme.md', 'other/alpha.json'],
	},
	{
		title: 'nested gitignore re-includes files',
		ignoreFiles: {'.gitignore': '*.js\n', 'src/.gitignore': '!alpha.js\n'},
		options: {gitignore: true},
		expected: ['root.txt', 'src/alpha.js', 'src/deep/alpha.js', 'src/deep/readme.md', 'other/alpha.json'],
	},
	{
		title: 'custom ignore file excludes an extension',
		ignoreFiles: {'.prettierignore': '*.js\n'},
		options: {ignoreFiles: '.prettierignore'},
		expected: ['root.txt', 'src/deep/readme.md', 'other/alpha.json'],
	},
];

for (const filterCase of filterCases) {
	for (const mode of resultModes) {
		test(`absolute deduplication: ${filterCase.title}, ${mode.title}`, async () => {
			const directory = createFixture();
			for (const [name, content] of Object.entries(filterCase.ignoreFiles ?? {})) {
				writeFile(path.join(directory, name), content);
			}

			const root = convertPathToPattern(directory);
			const result = await runGlobby(['**/*', '!missing', `${root}/**/*`, '!missing-again', '**/*'], {
				cwd: directory,
				absolute: true,
				unique: false,
				...filterCase.options,
				...mode.options,
			});

			assert.deepStrictEqual(result.map(entry => entry.path ?? entry).sort(), filterCase.expected.map(file => toAbsolutePath(directory, file)).sort());
		});
	}
}

for (const mode of resultModes) {
	for (const absolutePatterns of [false, true]) {
		test(`relative output mode preserves ${absolutePatterns ? 'absolute' : 'relative'} patterns in ${mode.title}`, async () => {
			const pattern = absolutePatterns ? `${fixtureRootPattern}/**/*` : '**/*';
			const result = await runGlobby([pattern, '!missing', pattern], {
				cwd: fixtureDirectory,
				absolute: false,
				...mode.options,
			});
			const expected = absolutePatterns ? fixtureFiles.map(file => toAbsolutePath(fixtureDirectory, file)) : fixtureFiles;

			assert.deepStrictEqual(result.map(entry => entry.path ?? entry).sort(), [...expected].sort());
		});
	}

	test(`absolute deduplication uses the default cwd in ${mode.title}`, async () => {
		const relativeRoot = convertPathToPattern(path.relative(process.cwd(), fixtureDirectory));
		const result = await runGlobby([`${relativeRoot}/**/*`, '!missing', `${fixtureRootPattern}/**/*`], {
			absolute: true,
			...mode.options,
		});

		assert.deepStrictEqual(result.map(entry => entry.path ?? entry).sort(), fixtureFiles.map(file => toAbsolutePath(fixtureDirectory, file)).sort());
	});

	for (const absoluteFirst of [false, true]) {
		test(`absolute deduplication preserves a symlinked cwd in ${mode.title}, absolute first: ${absoluteFirst}`, async () => {
			const parent = temporaryDirectory();
			const link = path.join(parent, 'linked');
			fs.symlinkSync(fixtureDirectory, link, 'junction');
			const linkedRoot = convertPathToPattern(link);
			const patterns = absoluteFirst ? [`${linkedRoot}/**/*`, '!missing', '**/*'] : ['**/*', '!missing', `${linkedRoot}/**/*`];
			const result = await runGlobby(patterns, {
				cwd: link,
				absolute: true,
				...mode.options,
			});

			assert.deepStrictEqual(result.map(entry => entry.path ?? entry).sort(), fixtureFiles.map(file => toAbsolutePath(link, file)).sort());
		});
	}

	test(`absolute deduplication expands overlapping directories in ${mode.title}`, async () => {
		const result = await runGlobby(['src', '!missing', `${fixtureRootPattern}/src`], {
			cwd: fixtureDirectory,
			absolute: true,
			...mode.options,
		});

		assert.deepStrictEqual(result.map(entry => entry.path ?? entry).sort(), ['src/alpha.js', 'src/deep/alpha.js', 'src/deep/readme.md'].map(file => toAbsolutePath(fixtureDirectory, file)).sort());
	});

	test(`absolute deduplication keeps unexpanded directories marked in ${mode.title}`, async () => {
		const result = await runGlobby(['src', '!missing', `${fixtureRootPattern}/src`], {
			cwd: fixtureDirectory,
			absolute: true,
			expandDirectories: false,
			onlyDirectories: true,
			markDirectories: true,
			...mode.options,
		});

		assert.deepStrictEqual(result.map(entry => entry.path ?? entry), [toAbsolutePath(fixtureDirectory, 'src/')]);
	});

	test(`absolute deduplication keeps a later positive re-inclusion in ${mode.title}`, async () => {
		const result = await runGlobby(['**/*', '!**/*.js', `${fixtureRootPattern}/src/**/*.js`], {
			cwd: fixtureDirectory,
			absolute: true,
			...mode.options,
		});
		const expected = ['root.txt', 'src/alpha.js', 'src/deep/alpha.js', 'src/deep/readme.md', 'other/alpha.json'];

		assert.deepStrictEqual(result.map(entry => entry.path ?? entry).sort(), expected.map(file => toAbsolutePath(fixtureDirectory, file)).sort());
	});

	test(`absolute deduplication keeps different files with the same basename in ${mode.title}`, async () => {
		const result = await runGlobby(['**/alpha.js', '!missing', `${fixtureRootPattern}/**/alpha.js`], {
			cwd: fixtureDirectory,
			absolute: true,
			...mode.options,
		});

		assert.deepStrictEqual(result.map(entry => entry.path ?? entry).sort(), ['src/alpha.js', 'src/deep/alpha.js', 'other/alpha.js'].map(file => toAbsolutePath(fixtureDirectory, file)).sort());
	});

	test(`absolute deduplication returns nothing when every task is excluded in ${mode.title}`, async () => {
		const result = await runGlobby(['**/*', '!**/*', `${fixtureRootPattern}/**/*`, '!**/*'], {
			cwd: fixtureDirectory,
			absolute: true,
			...mode.options,
		});

		assert.deepStrictEqual(result, []);
	});

	test(`absolute deduplication respects global ignore rules in ${mode.title}`, async t => {
		const directory = createFixture();
		const configDirectory = temporaryDirectory();
		const configFile = path.join(configDirectory, 'config');
		const ignoreFile = toAbsolutePath(configDirectory, 'ignore');
		writeFile(ignoreFile, '*.js\n');
		writeFile(configFile, `[core]\n\texcludesFile = "${ignoreFile}"\n`);
		setGitConfigGlobal(t, configFile);
		const root = convertPathToPattern(directory);
		const result = await runGlobby(['**/*', '!missing', `${root}/**/*`], {
			cwd: directory,
			absolute: true,
			globalGitignore: true,
			...mode.options,
		});

		assert.deepStrictEqual(result.map(entry => entry.path ?? entry).sort(), ['root.txt', 'src/deep/readme.md', 'other/alpha.json'].map(file => toAbsolutePath(directory, file)).sort());
	});
}

test('absolute deduplication preserves file names containing backslashes', async t => {
	if (path.sep === '\\') {
		t.skip('A backslash is a path separator on Windows');
		return;
	}

	const directory = createFixture([String.raw`a\b.js`, 'a/b.js']);
	const root = convertPathToPattern(directory);
	const result = await runGlobby(['**/*.js', '!missing', `${root}/**/*.js`], {cwd: directory, absolute: true});

	assert.deepStrictEqual(result.sort(), [String.raw`${directory}/a\b.js`, `${directory}/a/b.js`].sort());
});

test('absolute deduplication keeps the first entry in ordered APIs', async () => {
	const patterns = ['src/deep/alpha.js', '!missing', `${fixtureRootPattern}/**/*.js`];
	const options = {cwd: fixtureDirectory, absolute: true};
	const expected = [toAbsolutePath(fixtureDirectory, 'src/deep/alpha.js')];
	const syncResult = globbySync(patterns, options);
	const promiseResult = await globby(patterns, options);

	assert.deepStrictEqual(syncResult.slice(0, 1), expected);
	assert.deepStrictEqual(promiseResult.slice(0, 1), expected);
	assert.strictEqual(syncResult.filter(file => file === expected[0]).length, 1);
	assert.strictEqual(promiseResult.filter(file => file === expected[0]).length, 1);
});

test('absolute stream results stay unique when consumed slowly', async () => {
	const patterns = ['**/*', '!missing', `${fixtureRootPattern}/**/*`, '!missing-again', '**/*'];
	const entries = [];
	for await (const entry of globbyStream(patterns, {cwd: fixtureDirectory, absolute: true, objectMode: true})) {
		entries.push(entry);
		await new Promise(resolve => {
			setImmediate(resolve);
		});
	}

	assert.deepStrictEqual(entries.map(entry => entry.path).sort(), fixtureFiles.map(file => toAbsolutePath(fixtureDirectory, file)).sort());
});

for (const [name, search] of [
	['async', globby],
	['sync', globbySync],
	['stream', (patterns, options) => globbyStream(patterns, options).toArray()],
]) {
	for (const [disposition, content, expected] of [
		['kept', 'missing.js', ['keep.js']],
		['ignored', '[k]*.js', []],
	]) {
		test(`${name} duplicate ${disposition} results need one directory check`, async t => {
			const cwd = createFixture(['keep.js', '.customignore']);
			t.after(() => {
				fs.rmSync(cwd, {recursive: true, force: true});
			});
			fs.writeFileSync(path.join(cwd, '.customignore'), `${content}\nignored-directory/\n`);
			let directoryChecks = 0;
			const customFs = {
				...fs,
				lstatSync(filePath) {
					if (filePath === path.join(cwd, 'keep.js')) {
						directoryChecks++;
					}

					return fs.lstatSync(filePath);
				},
				promises: {
					...fs.promises,
					async lstat(filePath) {
						if (filePath === path.join(cwd, 'keep.js')) {
							directoryChecks++;
						}

						return fs.promises.lstat(filePath);
					},
				},
			};

			const result = await search(['*.js', '!missing.js', './*.js'], {
				cwd,
				ignoreFiles: '.customignore',
				onlyFiles: false,
				expandDirectories: false,
				fs: customFs,
			});

			assert.deepStrictEqual(result, expected);
			assert.strictEqual(directoryChecks, 1);
		});
	}
}

for (const mode of resultModes) {
	test(`async filtering preserves input order when checks finish out of order in ${mode.title}`, async () => {
		const cwd = createFixture(['first.js', 'drop.js', 'last.js', '.customignore']);
		fs.writeFileSync(path.join(cwd, '.customignore'), '/drop.js\nignored-directory/\n');
		const lastCheck = Promise.withResolvers();
		const checked = [];
		const customFs = {
			...fs,
			promises: {
				...fs.promises,
				async lstat(filePath) {
					const name = path.basename(filePath);
					if (name === 'first.js') {
						await lastCheck.promise;
					}

					const stats = await fs.promises.lstat(filePath);
					checked.push(name);
					if (name === 'last.js') {
						lastCheck.resolve();
					}

					return stats;
				},
			},
		};
		const result = await globby(['first.js', '!missing', 'drop.js', '!missing-again', 'last.js', '!missing-third', './first.js'], {
			cwd,
			ignoreFiles: '.customignore',
			onlyFiles: false,
			expandDirectories: false,
			fs: customFs,
			...mode.options,
		});

		assert.deepStrictEqual(result.map(entry => entry.path ?? entry), ['first.js', 'last.js']);
		assert.ok(checked.indexOf('last.js') < checked.indexOf('first.js'));
		assert.equal(checked.filter(name => name === 'first.js').length, 1);
	});
}
