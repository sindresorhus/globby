import fs from 'node:fs';
import process from 'node:process';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {temporaryDirectory} from 'tempy';
import {globby, globbySync} from '../index.js';
import {
	getParentDirectoryPrefix,
	adjustIgnorePatternsForParentDirectories,
	getParentGitignorePaths,
	findGitRoot,
	findGitRootSync,
	canReadRule,
	buildPrunePatternsAndGuards,
	toPosixPath,
} from '../utilities.js';

const convertPatternsForFastGlob = (rules, matcher, cwd, fsImplementation) => buildPrunePatternsAndGuards(rules, matcher, cwd, {fs: fsImplementation}).patterns;

const createVirtualGitFs = gitDirectories => {
	const stats = {
		isDirectory() {
			return true;
		},
		isFile() {
			return false;
		},
	};

	const statForPath = filePath => {
		const normalizedPath = path.resolve(filePath);
		if (gitDirectories.has(normalizedPath)) {
			return stats;
		}

		const error = new Error('Path not found');
		error.code = 'ENOENT';
		throw error;
	};

	return {
		statSync: statForPath,
		promises: {
			stat: async filePath => statForPath(filePath),
		},
	};
};

test('getParentDirectoryPrefix - single parent directory', () => {
	assert.strictEqual(getParentDirectoryPrefix('../foo'), '../');
	assert.strictEqual(getParentDirectoryPrefix('../**'), '../');
	assert.strictEqual(getParentDirectoryPrefix('../*.js'), '../');
});

test('getParentDirectoryPrefix - multiple parent directories', () => {
	assert.strictEqual(getParentDirectoryPrefix('../../foo'), '../../');
	assert.strictEqual(getParentDirectoryPrefix('../../../bar/**'), '../../../');
});

test('getParentDirectoryPrefix - no parent directory', () => {
	assert.strictEqual(getParentDirectoryPrefix('foo'), '');
	assert.strictEqual(getParentDirectoryPrefix('src/**'), '');
	assert.strictEqual(getParentDirectoryPrefix('**/*.js'), '');
});

test('getParentDirectoryPrefix - relative current directory', () => {
	assert.strictEqual(getParentDirectoryPrefix('./foo'), '');
	assert.strictEqual(getParentDirectoryPrefix('./src/**'), '');
});

test('getParentDirectoryPrefix - ignores negation prefix', () => {
	assert.strictEqual(getParentDirectoryPrefix('!../foo'), '../');
	assert.strictEqual(getParentDirectoryPrefix('!../../bar/**'), '../../');
});

test('adjustIgnorePatternsForParentDirectories - single level parent', () => {
	const result = adjustIgnorePatternsForParentDirectories(
		['../**'],
		['**/node_modules/**', '**/dist/**'],
	);
	assert.deepStrictEqual(result, ['../**/node_modules/**', '../**/dist/**']);
});

test('adjustIgnorePatternsForParentDirectories - double level parent', () => {
	const result = adjustIgnorePatternsForParentDirectories(
		['../../foo/**'],
		['**/node_modules/**'],
	);
	assert.deepStrictEqual(result, ['../../**/node_modules/**']);
});

test('adjustIgnorePatternsForParentDirectories - no adjustment for non-globstar patterns', () => {
	const result = adjustIgnorePatternsForParentDirectories(
		['../**'],
		['node_modules/**', 'dist/'],
	);
	assert.deepStrictEqual(result, ['node_modules/**', 'dist/']);
});

test('adjustIgnorePatternsForParentDirectories - already prefixed ignores', () => {
	const result = adjustIgnorePatternsForParentDirectories(
		['../**'],
		['../**/build/**', '**/node_modules/**'],
	);
	assert.deepStrictEqual(result, ['../**/build/**', '../**/node_modules/**']);
});

test('adjustIgnorePatternsForParentDirectories - mixed pattern bases', () => {
	const result = adjustIgnorePatternsForParentDirectories(
		['../**', 'src/**'],
		['**/node_modules/**'],
	);
	assert.deepStrictEqual(result, ['**/node_modules/**'], 'should not adjust when patterns have different bases');
});

test('adjustIgnorePatternsForParentDirectories - all patterns with same prefix', () => {
	const result = adjustIgnorePatternsForParentDirectories(
		['../../lib/**', '../../*.js'],
		['**/test/**'],
	);
	assert.deepStrictEqual(result, ['../../**/test/**']);
});

test('adjustIgnorePatternsForParentDirectories - no parent directories', () => {
	const result = adjustIgnorePatternsForParentDirectories(
		['src/**', 'lib/**'],
		['**/node_modules/**'],
	);
	assert.deepStrictEqual(result, ['**/node_modules/**'], 'should not adjust when no parent directories');
});

test('adjustIgnorePatternsForParentDirectories - empty ignore array', () => {
	const result = adjustIgnorePatternsForParentDirectories(
		['../**'],
		[],
	);
	assert.deepStrictEqual(result, []);
});

test('adjustIgnorePatternsForParentDirectories - empty pattern array', () => {
	const result = adjustIgnorePatternsForParentDirectories(
		[],
		['**/node_modules/**'],
	);
	assert.deepStrictEqual(result, ['**/node_modules/**']);
});

test('adjustIgnorePatternsForParentDirectories - mixed globstar and non-globstar', () => {
	const result = adjustIgnorePatternsForParentDirectories(
		['../**'],
		['**/node_modules/**', 'build/', 'dist/**', '**/test/**'],
	);
	assert.deepStrictEqual(result, ['../**/node_modules/**', 'build/', 'dist/**', '../**/test/**']);
});

test('adjustIgnorePatternsForParentDirectories - negated patterns still adjust', () => {
	const result = adjustIgnorePatternsForParentDirectories(
		['../**', '!../dist/**'],
		['**/node_modules/**'],
	);
	assert.deepStrictEqual(result, ['../**/node_modules/**']);
});

test('adjustIgnorePatternsForParentDirectories - patterns with different parent levels', () => {
	const result = adjustIgnorePatternsForParentDirectories(
		['../**', '../../bar/**'],
		['**/node_modules/**'],
	);
	assert.deepStrictEqual(result, ['**/node_modules/**'], 'should not adjust when parent levels differ');
});

test('adjustIgnorePatternsForParentDirectories - single pattern single ignore', () => {
	const result = adjustIgnorePatternsForParentDirectories(
		['../foo'],
		['**/node_modules/**'],
	);
	assert.deepStrictEqual(result, ['../**/node_modules/**']);
});

test('adjustIgnorePatternsForParentDirectories - ignore with leading slash', () => {
	const result = adjustIgnorePatternsForParentDirectories(
		['../**'],
		['/absolute/path/**', '**/node_modules/**'],
	);
	assert.deepStrictEqual(result, ['/absolute/path/**', '../**/node_modules/**'], 'should not adjust absolute paths');
});

test('adjustIgnorePatternsForParentDirectories - bare ** pattern', () => {
	const result = adjustIgnorePatternsForParentDirectories(
		['../**'],
		['**'],
	);
	assert.deepStrictEqual(result, ['**'], 'bare ** without trailing slash is not adjusted');
});

test('adjustIgnorePatternsForParentDirectories - empty string in patterns', () => {
	const result = adjustIgnorePatternsForParentDirectories(
		['', '../**'],
		['**/test/**'],
	);
	assert.deepStrictEqual(result, ['**/test/**'], 'mixed empty and parent patterns should not adjust');
});

test('adjustIgnorePatternsForParentDirectories - many parent levels', () => {
	const result = adjustIgnorePatternsForParentDirectories(
		['../../../../../deep/**'],
		['**/test/**', '**/node_modules/**'],
	);
	assert.deepStrictEqual(result, ['../../../../../**/test/**', '../../../../../**/node_modules/**']);
});

// A pattern that is nothing but `..` steps out of the cwd, and the directory expansion spells it `../**` before this runs, so the helper has to read the bare form too: with the expansion off, the bare form is what reaches it, and a rule meant for the parent directory was then left pointing at the cwd.
test('getParentDirectoryPrefix - a pattern that is nothing but ..', () => {
	assert.strictEqual(getParentDirectoryPrefix('..'), '../', 'a bare .. steps out of the cwd');
	assert.strictEqual(getParentDirectoryPrefix('../..'), '../../', 'every step out is part of the prefix');
	assert.strictEqual(getParentDirectoryPrefix('..foo'), '', 'a name that starts with dots is not a parent reference');
});

test('getParentDirectoryPrefix - three dots', () => {
	assert.strictEqual(getParentDirectoryPrefix('.../foo'), '', 'three dots is not a valid parent reference');
});

test('getParentGitignorePaths includes git root when repo is at filesystem root', () => {
	const filesystemRoot = path.parse(process.cwd()).root;
	const projectDirectory = path.join(filesystemRoot, 'project');
	const packagesDirectory = path.join(projectDirectory, 'packages');
	const childDirectory = path.join(packagesDirectory, 'app');

	const result = getParentGitignorePaths(filesystemRoot, childDirectory);

	assert.deepStrictEqual(result, [
		path.join(filesystemRoot, '.gitignore'),
		path.join(projectDirectory, '.gitignore'),
		path.join(packagesDirectory, '.gitignore'),
		path.join(childDirectory, '.gitignore'),
	]);
});

test('getParentGitignorePaths returns empty when cwd is outside git root', () => {
	const gitRoot = path.join(process.cwd(), 'repo-root');
	const outsideDirectory = path.resolve(gitRoot, '..', 'sibling');

	const result = getParentGitignorePaths(gitRoot, outsideDirectory);

	assert.deepStrictEqual(result, []);
});

test('getParentGitignorePaths uses resolved paths and includes an equal cwd', () => {
	const repository = path.resolve('parent-ignore-repository');
	const nested = path.join(repository, 'sub', 'deep');
	const expected = [
		path.join(repository, '.gitignore'),
		path.join(repository, 'sub', '.gitignore'),
		path.join(nested, '.gitignore'),
	];

	assert.deepStrictEqual(getParentGitignorePaths(repository, nested), expected);
	assert.deepStrictEqual(getParentGitignorePaths('parent-ignore-repository', 'parent-ignore-repository/sub/deep'), expected);
	assert.deepStrictEqual(getParentGitignorePaths(`${repository}/sub/..`, `${nested}/../deep/`), expected);
	assert.deepStrictEqual(getParentGitignorePaths(repository, repository), [path.join(repository, '.gitignore')]);
});

// Tests for input validation
test('findGitRoot validates cwd parameter', async () => {
	await assert.rejects(
		() => findGitRoot(123),
		{name: 'TypeError', message: 'cwd must be a string'},
	);

	await assert.rejects(
		() => findGitRoot(null),
		{name: 'TypeError', message: 'cwd must be a string'},
	);

	assert.throws(
		() => findGitRootSync(undefined),
		{name: 'TypeError', message: 'cwd must be a string'},
	);
});

test('getParentGitignorePaths validates parameters', () => {
	assert.throws(
		() => getParentGitignorePaths('valid', 123),
		{name: 'TypeError', message: 'cwd must be a string'},
	);

	assert.throws(
		() => getParentGitignorePaths(123, 'valid'),
		{name: 'TypeError', message: 'gitRoot must be a string or undefined'},
	);

	// Should not throw with valid parameters
	getParentGitignorePaths('/git/root', '/git/root/sub');
	getParentGitignorePaths(undefined, '/some/path');
});

test('findGitRoot reflects repositories created after the first lookup', async () => {
	const projectRoot = path.join(temporaryDirectory(), 'project');
	fs.mkdirSync(projectRoot, {recursive: true});

	assert.strictEqual(await findGitRoot(projectRoot), undefined);
	assert.strictEqual(findGitRootSync(projectRoot), undefined);

	fs.mkdirSync(path.join(projectRoot, '.git'));

	assert.strictEqual(await findGitRoot(projectRoot), projectRoot);
	assert.strictEqual(findGitRootSync(projectRoot), projectRoot);
});

test('findGitRoot respects custom filesystem implementations', async () => {
	const virtualProjectRoot = path.join(temporaryDirectory(), 'virtual-project');
	fs.mkdirSync(virtualProjectRoot, {recursive: true});

	assert.strictEqual(await findGitRoot(virtualProjectRoot), undefined);
	assert.strictEqual(findGitRootSync(virtualProjectRoot), undefined);

	const virtualFs = createVirtualGitFs(new Set([path.join(virtualProjectRoot, '.git')]));

	assert.strictEqual(await findGitRoot(virtualProjectRoot, virtualFs), virtualProjectRoot);
	assert.strictEqual(findGitRootSync(virtualProjectRoot, virtualFs), virtualProjectRoot);
});

// Test for the patterns handed to fast-glob so it can skip ignored directories.
test('convertPatternsForFastGlob builds prune patterns from ignore rules', () => {
	const repository = path.resolve('/repo');
	const ignored = () => ({ignored: true, unignored: false});
	const convert = (rules, cwd = repository) => convertPatternsForFastGlob(rules, ignored, cwd);

	// No separator: the rule matches at any depth below its own ignore file. A directory rule can only name what is inside the directory, so that a file of the same name is not dropped.
	assert.deepStrictEqual(convert([{pattern: 'node_modules/', directory: repository}]), ['**/node_modules/*', '**/node_modules/*/**']);

	// A separator anchors the rule to the directory of its ignore file.
	assert.deepStrictEqual(convert([{pattern: '/build/', directory: repository}]), ['build/*', 'build/*/**']);

	// A rule from a parent ignore file still prunes when the glob runs from a subdirectory.
	assert.deepStrictEqual(
		convert([{pattern: 'node_modules/', directory: repository}], path.resolve('/repo/packages/app')),
		['**/node_modules/*', '**/node_modules/*/**'],
	);

	// An anchored rule pointing outside the cwd has nothing to prune.
	assert.deepStrictEqual(
		convert([{pattern: '/build/', directory: repository}], path.resolve('/repo/packages/app')),
		[],
	);

	// A negation that could name the directory rules out skipping it at every depth, so only the occurrence beside the ignore file (which the matcher can verify) is pruned.
	assert.deepStrictEqual(
		convert([
			{pattern: 'mount/', directory: repository},
			{pattern: '!sub/mount/', directory: repository},
		]),
		['mount/*', 'mount/*/**'],
	);

	// A negation that cannot name the directory leaves the rule prunable at any depth.
	assert.deepStrictEqual(
		convert([
			{pattern: 'mount/', directory: repository},
			{pattern: '!keep.log', directory: repository},
		]),
		['**/mount/*', '**/mount/*/**'],
	);

	// Micromatch-special characters in a literal name are escaped so they cannot be misread as syntax.
	assert.deepStrictEqual(convert([{pattern: '/a+(b)/', directory: repository}]), [String.raw`a\+\(b\)/*`, String.raw`a\+\(b\)/*/**`]);

	// A glob rule containing syntax gitignore treats literally cannot be translated, so nothing is pruned.
	assert.deepStrictEqual(convert([{pattern: '/gen*(x)/', directory: repository}]), []);

	// A character class is not translated: fast-glob reads `[bc]` as the class and as the literal brackets at once, so a rule carrying one would skip a directory the rule does not exclude. A `?` is not translated either, and for the other side of the same coin: it is one byte in git and one character in a pattern, and one character outside ASCII is more than one byte, so a pattern with a `?` in it skipped the directory `é` and everything in it. `*` translates, since a run of characters and a run of bytes name the same paths.
	assert.deepStrictEqual(convert([{pattern: 'bui?d/', directory: repository}]), []);
	assert.deepStrictEqual(convert([{pattern: '[bc]ache/', directory: repository}]), []);
	assert.deepStrictEqual(convert([{pattern: 'bui*d/', directory: repository}]), ['**/bui*d/*', '**/bui*d/*/**']);

	// An explicit `**/` prefix is equivalent to a bare directory name and prunes the same way, including at any depth when an unrelated negation is present (a plain glob could not).
	assert.deepStrictEqual(convert([{pattern: '**/generated/', directory: repository}]), ['**/generated/*', '**/generated/*/**']);
	assert.deepStrictEqual(
		convert([
			{pattern: '**/build/', directory: repository},
			{pattern: '!keep.log', directory: repository},
		]),
		['**/build/*', '**/build/*/**'],
	);

	// Without a matcher nothing can be verified, so nothing is pruned.
	assert.deepStrictEqual(convertPatternsForFastGlob([{pattern: 'a/', directory: repository}], undefined, repository), []);
});

// A glob cannot be looked up before it has been walked, so a rule with one in it is pruned whatever it names. Without the check it was never pruned, which for a common shape like `packages/*/dist` meant walking every ignored directory in full.
test('convertPatternsForFastGlob prunes an anchored rule that holds a wildcard', () => {
	const repository = temporaryDirectory();
	fs.mkdirSync(path.join(repository, 'packages', 'a', 'dist'), {recursive: true});
	fs.writeFileSync(path.join(repository, '.gitignore'), 'packages/*/dist\n');
	const ignored = () => ({ignored: true, unignored: false});

	assert.deepStrictEqual(
		convertPatternsForFastGlob([{pattern: 'packages/*/dist', directory: repository}], ignored, repository, fs),
		['packages/*/dist'],
	);
	assert.deepStrictEqual(
		convertPatternsForFastGlob([{pattern: 'packages/*/dist/', directory: repository}], ignored, repository, fs),
		['packages/*/dist/*', 'packages/*/dist/*/**'],
	);
});

test('ignore-file search patterns determine the directory prune shape', () => {
	const repository = path.resolve('/repo');
	const rules = [{pattern: 'build/', directory: repository}];
	const ignored = () => ({ignored: true, unignored: false});

	assert.deepStrictEqual(buildPrunePatternsAndGuards(rules, ignored, repository).patterns, ['**/build/*', '**/build/*/**']);
	assert.deepStrictEqual(
		buildPrunePatternsAndGuards(rules, ignored, repository, {ignoreFileSearchPatterns: ['**/.gitignore']}).patterns,
		['**/build/**'],
	);
	assert.deepStrictEqual(
		buildPrunePatternsAndGuards(rules, ignored, repository, {ignoreFileSearchPatterns: ['**/build']}).patterns,
		[],
	);
});

// A negation that is a plain name, spaces and ordinary escapes included, is compared by name, so an unrelated one leaves the any-depth prune in place. Turning that off made a monorepo with a nested `node_modules` in every package walk all of them.
test('convertPatternsForFastGlob keeps the any-depth prune beside a negation of a plain name', () => {
	const repository = temporaryDirectory();
	const ignored = () => ({ignored: true, unignored: false});
	for (const negation of ['!foo', '!My Folder/', String.raw`!\#name`, String.raw`!a\b`]) {
		const rules = [{pattern: 'node_modules/', directory: repository}, {pattern: negation, directory: repository}];
		assert.ok(convertPatternsForFastGlob(rules, ignored, repository, fs).includes('**/node_modules/*'), negation);
	}
});

// The same rule declared by more than one file, and the same directory named by more than one rule, are each one pattern for fast-glob to compile and hold.
test('convertPatternsForFastGlob keeps one of each pattern', () => {
	const repository = temporaryDirectory();
	fs.mkdirSync(path.join(repository, 'build'));
	fs.writeFileSync(path.join(repository, '.gitignore'), 'build\n');
	const ignored = () => ({ignored: true, unignored: false});
	const rule = {pattern: 'build', directory: repository};

	assert.deepStrictEqual(convertPatternsForFastGlob([rule, rule, rule], ignored, repository, fs), ['**/build']);
});

// The directory the prunes are anchored at is the one the provided fs says the cwd really is. Left to the real file system, a cwd that only the custom fs can resolve cannot be resolved at all, the rules of the repository fall outside it, and nothing is pruned.
test('convertPatternsForFastGlob resolves the cwd with the provided fs', () => {
	const repository = path.resolve('/repo');
	const ignored = () => ({ignored: true, unignored: false});
	const fsImplementation = {
		realpathSync: filePath => path.resolve(filePath) === path.resolve('/link') ? repository : path.resolve(filePath),
	};

	assert.deepStrictEqual(
		convertPatternsForFastGlob([{pattern: '/build/', directory: repository}], ignored, path.resolve('/link'), fsImplementation),
		['build/*', 'build/*/**'],
	);
	assert.deepStrictEqual(convertPatternsForFastGlob([{pattern: '/build/', directory: repository}], ignored, path.resolve('/link')), []);
});

// A pattern that names one path and no wildcard can only let the search skip a directory when that path is a directory, so a rule naming a file is not turned into a pattern at all. Handing fast-glob a pattern per rule that skips no traversal is what made a large .gitignore slow to read.
test('convertPatternsForFastGlob only prunes a named path that is a directory', () => {
	const repository = temporaryDirectory();
	fs.mkdirSync(path.join(repository, 'build'));
	fs.writeFileSync(path.join(repository, 'a.log'), '');
	const ignored = () => ({ignored: true, unignored: false});

	assert.deepStrictEqual(convertPatternsForFastGlob([{pattern: '/build', directory: repository}], ignored, repository, fs), ['build']);
	assert.deepStrictEqual(convertPatternsForFastGlob([{pattern: '/a.log', directory: repository}], ignored, repository, fs), []);

	// A trailing slash says the rule names a directory, so there is nothing to look up.
	assert.deepStrictEqual(convertPatternsForFastGlob([{pattern: '/a.log/', directory: repository}], ignored, repository, fs), ['a.log/*', 'a.log/*/**']);
});

test('toPosixPath only rewrites the platform separator', () => {
	assert.strictEqual(toPosixPath('a/b/c'), 'a/b/c');
	// A backslash is an ordinary character in a file name on POSIX, so only Windows rewrites it.
	assert.strictEqual(toPosixPath(String.raw`a\b/c`), process.platform === 'win32' ? 'a/b/c' : String.raw`a\b/c`);
});

// Test for no stack overflow with deep directories
test('findGitRoot handles deep directory structures without stack overflow', async () => {
	const temporary = temporaryDirectory();

	// Create a deep directory structure (100 levels to avoid filesystem limits)
	let deepPath = temporary;
	for (let i = 0; i < 100; i++) {
		deepPath = path.join(deepPath, `level${i % 10}`);
	}

	fs.mkdirSync(deepPath, {recursive: true});

	// Should not cause stack overflow
	const result = await findGitRoot(deepPath);
	assert.strictEqual(result, undefined); // No git root found

	const syncResult = findGitRootSync(deepPath);
	assert.strictEqual(syncResult, undefined);
});

// The ignore patterns are rebased onto the parent directory the patterns step out from, so that they name the same place whichever the search starts in. With the directory expansion off the patterns reach the rebasing as they were written, and a pattern of nothing but `..` left the rebasing with no prefix to work from, so a rule meant for the parent directory went on naming the cwd instead.
test('a pattern of nothing but .. still rebases the ignore patterns', async () => {
	const temporary = temporaryDirectory();
	const parent = path.join(temporary, 'a', 'b');
	const cwd = path.join(parent, 'c');
	fs.mkdirSync(cwd, {recursive: true});
	fs.writeFileSync(path.join(parent, 'sibling.txt'), '');
	fs.writeFileSync(path.join(parent, 'keep.txt'), '');
	fs.writeFileSync(path.join(cwd, 'own.txt'), '');

	const patterns = ['..', '../*.txt'];
	const expected = ['../keep.txt', '../c/own.txt'];

	// With the expansion off, `..` names a directory and only files are wanted, so what is left comes from `../*.txt` alone. The rule has to reach the same place either way.
	const withoutExpansion = ['../keep.txt'];

	assert.deepStrictEqual(globbySync(patterns, {cwd, ignore: ['**/sibling.txt']}), expected);
	assert.deepStrictEqual(globbySync(patterns, {cwd, ignore: ['**/sibling.txt'], expandDirectories: false}), withoutExpansion);
	assert.deepStrictEqual(await globby(patterns, {cwd, ignore: ['**/sibling.txt']}), expected);
	assert.deepStrictEqual(await globby(patterns, {cwd, ignore: ['**/sibling.txt'], expandDirectories: false}), withoutExpansion);
});

// Whether a rule has a readable form is asked of every rule of every ignore file on every call, and asking it is what builds the regular expression, so the answers are held per rule text. A rule that cannot be read is one the matcher would throw on part way through a search, and holding an answer must not turn one call into the answer for another.
test('canReadRule answers the same for a rule however often it is asked', () => {
	// The answers are per rule. A pattern containing a literal backslash and parenthesis remains readable on repeated calls.
	for (const rule of ['keep.js', 'build/', 'a/**/b', String.raw`:\\(`, '[!a]b', String.raw`:\\(x`]) {
		assert.strictEqual(canReadRule(rule), true, rule);
		assert.strictEqual(canReadRule(rule), true, `${rule} asked again`);
	}
});
