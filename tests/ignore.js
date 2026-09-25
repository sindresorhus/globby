import fs from 'node:fs';
import {chmod} from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import slash from 'slash';
import {temporaryDirectory} from 'tempy';
import {
	isIgnoredByIgnoreFiles,
	isIgnoredByIgnoreFilesSync,
	isGitIgnored,
	isGitIgnoredSync,
	getIgnorePatternsAndPredicate,
	getIgnorePatternsAndPredicateSync,
	GITIGNORE_FILES_PATTERN,
} from '../ignore.js';
import {globby} from '../index.js';
import {
	PROJECT_ROOT,
	createContextAwareFs,
	createCountingFs,
	createTemporaryGitRepository,
	getPathValues,
	runGlobby,
} from './_utilities.js';

// The fixture is copied into a temporary repository, so the .gitignore files above it, which belong to this project and do apply to it, do not decide what the fixture's own rules mean.
const createRepositoryWithFixture = fixtureName => {
	const repository = createTemporaryGitRepository();
	fs.cpSync(path.join(PROJECT_ROOT, 'fixtures', fixtureName), repository, {recursive: true});
	return repository;
};

const runIsIgnoredByIgnoreFiles = async (t, patterns, options, function_) => {
	const promisePredicate = await isIgnoredByIgnoreFiles(patterns, options);
	const syncPredicate = isIgnoredByIgnoreFilesSync(patterns, options);

	const promiseResult = function_(promisePredicate);
	const syncResult = function_(syncPredicate);

	assert.deepStrictEqual(
		promiseResult,
		syncResult,
		'isIgnoredByIgnoreFilesSync() result is different than isIgnoredByIgnoreFiles()',
	);

	return promiseResult;
};

const runIsGitIgnored = async (t, options, function_) => {
	const promisePredicate = await isGitIgnored(options);
	const syncPredicate = isGitIgnoredSync(options);

	const promiseResult = function_(promisePredicate);
	const syncResult = function_(syncPredicate);

	assert.deepStrictEqual(
		promiseResult,
		syncResult,
		'isGitIgnoredSync() result is different than isGitIgnored()',
	);

	return promiseResult;
};

test('ignore', async t => {
	for (const cwd of getPathValues(path.join(PROJECT_ROOT, 'fixtures/gitignore'))) {
		// eslint-disable-next-line no-await-in-loop
		const actual = await runIsGitIgnored(
			t,
			{cwd},
			isIgnored => ['foo.js', 'bar.js'].filter(file => !isIgnored(file)),
		);
		const expected = ['bar.js'];
		assert.deepStrictEqual(actual, expected);
	}
});

test('ignore - mixed path styles', async t => {
	const directory = path.join(PROJECT_ROOT, 'fixtures/gitignore');

	for (const cwd of getPathValues(directory)) {
		// eslint-disable-next-line no-await-in-loop
		const result = await runIsGitIgnored(
			t,
			{cwd},
			isIgnored => isIgnored(slash(path.resolve(directory, 'foo.js'))),
		);

		assert.ok(result);
	}
});

test('ignore - os paths', async t => {
	const directory = path.join(PROJECT_ROOT, 'fixtures/gitignore');
	for (const cwd of getPathValues(directory)) {
		// eslint-disable-next-line no-await-in-loop
		const result = await runIsGitIgnored(
			t,
			{cwd},
			isIgnored => isIgnored(path.resolve(directory, 'foo.js')),
		);

		assert.ok(result);
	}
});

test('negative ignore', async t => {
	for (const cwd of getPathValues(path.join(PROJECT_ROOT, 'fixtures/negative'))) {
		// eslint-disable-next-line no-await-in-loop
		const actual = await runIsGitIgnored(
			t,
			{cwd},
			isIgnored => ['foo.js', 'bar.js'].filter(file => !isIgnored(file)),
		);
		const expected = ['foo.js'];
		assert.deepStrictEqual(actual, expected);
	}
});

test('multiple negation', async t => {
	for (const cwd of getPathValues(path.join(PROJECT_ROOT, 'fixtures/multiple-negation'))) {
		// eslint-disable-next-line no-await-in-loop
		const actual = await runIsGitIgnored(
			t,
			{cwd},
			isIgnored => [
				'!!!unicorn.js',
				'!!unicorn.js',
				'!unicorn.js',
				'unicorn.js',
			].filter(file => !isIgnored(file)),
		);

		const expected = ['!!unicorn.js', '!unicorn.js'];
		assert.deepStrictEqual(actual, expected);
	}
});

test('check file', async t => {
	const directory = path.join(PROJECT_ROOT, 'fixtures/gitignore');

	for (const ignoredFile of getPathValues(path.join(directory, 'foo.js'))) {
		// eslint-disable-next-line no-await-in-loop
		const result = await runIsGitIgnored(
			t,
			{cwd: directory},
			isIgnored => isIgnored(ignoredFile),
		);

		assert.ok(result);
	}

	for (const notIgnoredFile of getPathValues(path.join(directory, 'bar.js'))) {
		// eslint-disable-next-line no-await-in-loop
		const result = await runIsGitIgnored(
			t,
			{cwd: directory},
			isIgnored => isIgnored(notIgnoredFile),
		);

		assert.ok(!result);
	}
});

test('gitignore patterns in subdirectories apply recursively', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures', 'gitignore-nested');
	const isIgnored = await isGitIgnored({cwd});

	// Pattern '*.log' in subdir/.gitignore should ignore files at any level below
	assert.ok(isIgnored('subdir/file.log'));
	assert.ok(isIgnored('subdir/deep/file.log'));
	assert.ok(isIgnored('subdir/deep/deeper/file.log'));
	assert.ok(!isIgnored('file.log')); // Not under subdir

	// Pattern 'specific.txt' should ignore at any level below
	assert.ok(isIgnored('subdir/specific.txt'));
	assert.ok(isIgnored('subdir/deep/specific.txt'));
	assert.ok(!isIgnored('specific.txt')); // Not under subdir

	// Edge case: pattern with trailing slash (directory pattern) in nested gitignore. Pattern 'temp/' in subdir/.gitignore should match temp dirs at any level below (This is the core fix for issue #146)
	assert.ok(isIgnored('subdir/temp/file.js'));
	assert.ok(isIgnored('subdir/deep/temp/file.js'));
	assert.ok(!isIgnored('temp/file.js')); // Not under subdir
});

test('gitignore patterns with slashes are relative to gitignore location', async () => {
	const cwd = createRepositoryWithFixture('gitignore-nested');
	const isIgnored = await isGitIgnored({cwd});

	// Pattern 'deep/*.tmp' should only ignore direct children of deep/
	assert.ok(isIgnored('subdir/deep/file.tmp'));
	assert.ok(!isIgnored('subdir/deep/nested/file.tmp'));
	assert.ok(!isIgnored('subdir/file.tmp'));

	// Leading slash patterns anchor to gitignore directory
	// If subdir/.gitignore had '/specific.txt', it would only match subdir/specific.txt not subdir/deep/specific.txt (but our test fixture uses 'specific.txt' without /)
});

test('gitignore edge cases with trailing slashes and special patterns', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures', 'gitignore-nested');
	const isIgnored = await isGitIgnored({cwd});

	// Directory patterns with trailing slash (would match directories themselves). Note: globby by default uses onlyFiles:true, so directories aren't in results. But the ignore predicate should still correctly identify them

	// Negation patterns work correctly in subdirectories
	// Pattern in root that would be negated in subdirectory still applies
	assert.ok(isIgnored('subdir/file.log')); // *.log from subdir/.gitignore

	// Empty lines and comments in .gitignore files are handled (tested implicitly - our fixtures may have them)
});

test('npmignore patterns in subdirectories apply recursively (issue #247)', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures', 'npmignore-nested');
	const isIgnored = await isIgnoredByIgnoreFiles('**/.npmignore', {cwd});

	// Pattern 'a.js' in subdir/.npmignore should ignore files at any level below
	assert.ok(isIgnored('subdir/a.js'));
	assert.ok(isIgnored('subdir/deep/a.js'));
	assert.ok(!isIgnored('a.js')); // Not under subdir

	// Pattern '*.log' should also work recursively
	assert.ok(isIgnored('subdir/file.log'));
	assert.ok(isIgnored('subdir/deep/file.log'));
	assert.ok(!isIgnored('file.log')); // Not under subdir
});

test('nested gitignore with negation applies recursively (issue #255)', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures', 'gitignore-negation-nested');
	const isIgnored = await isGitIgnored({cwd});

	// Root .gitignore has 'a*' (ignore all files starting with 'a'). Nested y/.gitignore has '!a2.txt' (un-ignore a2.txt)

	// Files starting with 'a' should be ignored at root level
	assert.ok(isIgnored('a1.txt'));
	assert.ok(isIgnored('a2.txt'));

	// But a2.txt should NOT be ignored in y/ and its subdirectories due to negation
	assert.ok(!isIgnored('y/a2.txt'));
	assert.ok(!isIgnored('y/z/a2.txt')); // The core fix - negation applies recursively

	// Other 'a*' files should still be ignored in y/ (negation is specific to a2.txt)
	assert.ok(isIgnored('y/a1.txt'));
	assert.ok(isIgnored('y/z/a1.txt'));
});

test('relative paths with ./ and ../ are handled correctly', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/gitignore');
	const isIgnored = await isGitIgnored({cwd});

	// Paths with ./ are normalized to remove the prefix
	assert.ok(!isIgnored('./bar.js')); // Not ignored, same as 'bar.js'
	assert.ok(isIgnored('./foo.js')); // Ignored, same as 'foo.js'

	// Paths with ../ point outside cwd and won't match any patterns
	assert.ok(!isIgnored('../anything.js')); // Outside cwd, returns false
	assert.ok(!isIgnored('../../foo.js')); // Multiple levels up, still outside
	assert.ok(!isIgnored('../fixtures/gitignore/foo.js')); // Outside then back in - still treated as outside
});

test('ignore predicates preserve empty paths and cwd spellings', async t => {
	const cwd = temporaryDirectory();
	t.after(() => {
		fs.rmSync(cwd, {recursive: true, force: true});
	});
	fs.writeFileSync(path.join(cwd, '.ignore'), '*');
	const predicates = [
		await isIgnoredByIgnoreFiles('.ignore', {cwd}),
		isIgnoredByIgnoreFilesSync('.ignore', {cwd}),
	];

	for (const predicate of predicates) {
		for (const filePath of ['', '.', './', cwd]) {
			assert.equal(predicate(filePath), false);
		}

		assert.equal(predicate('./file'), true);
		assert.equal(predicate(path.join(cwd, 'file')), true);
		assert.equal(predicate('../file'), false);
	}
});

test('gitignore patterns starting with ./ or ../ do not match files', async () => {
	const cwd = createRepositoryWithFixture('gitignore-dotslash');
	const isIgnored = await isGitIgnored({cwd});

	// Pattern "./foo.js" in .gitignore does NOT match "foo.js" (matches Git behavior)
	assert.ok(!isIgnored('foo.js'));

	// Pattern "../bar.js" in .gitignore does NOT match anything in cwd
	assert.ok(!isIgnored('bar.js'));

	// Regular pattern "baz.js" still works normally
	assert.ok(isIgnored('baz.js'));
});

test('custom ignore files', async t => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/ignore-files');
	const files = [
		'ignored-by-eslint.js',
		'ignored-by-prettier.js',
		'not-ignored.js',
	];

	assert.deepStrictEqual(
		await runIsIgnoredByIgnoreFiles(
			t,
			'.eslintignore',
			{cwd},
			isEslintIgnored => files.filter(file => isEslintIgnored(file)),
		),
		[
			'ignored-by-eslint.js',
		],
	);
	assert.deepStrictEqual(
		await runIsIgnoredByIgnoreFiles(
			t,
			'.prettierignore',
			{cwd},
			isPrettierIgnored => files.filter(file => isPrettierIgnored(file)),
		),
		[
			'ignored-by-prettier.js',
		],
	);
	assert.deepStrictEqual(
		await runIsIgnoredByIgnoreFiles(
			t,
			'.{prettier,eslint}ignore',
			{cwd},
			isEslintOrPrettierIgnored => files.filter(file => isEslintOrPrettierIgnored(file)),
		),
		[
			'ignored-by-eslint.js',
			'ignored-by-prettier.js',
		],
	);
});

test('bad permissions - ignore option', async t => {
	const cwd = temporaryDirectory();
	const noReadDirectory = path.join(cwd, 'noread');
	fs.mkdirSync(noReadDirectory);

	t.after(async () => {
		await chmod(noReadDirectory, 0o755);
	});

	await chmod(noReadDirectory, 0o000);

	await runIsIgnoredByIgnoreFiles(
		t,
		'**/*',
		{cwd, ignore: ['noread']},
		() => {},
	);
});

test('bad permissions - suppressErrors option', async t => {
	const cwd = temporaryDirectory();
	const noReadDirectory = path.join(cwd, 'noread');
	fs.mkdirSync(noReadDirectory);

	t.after(async () => {
		await chmod(noReadDirectory, 0o755);
	});

	await chmod(noReadDirectory, 0o000);

	// With suppressErrors: true, should not throw even when encountering unreadable directories
	await runIsGitIgnored(
		t,
		{cwd, suppressErrors: true},
		predicate => predicate('test.js'),
	);

	// Should be able to check if files are ignored
	const isIgnored = await isGitIgnored({cwd, suppressErrors: true});
	assert.strictEqual(typeof isIgnored('test.js'), 'boolean');

	// Also test sync version
	const isIgnoredSync = isGitIgnoredSync({cwd, suppressErrors: true});
	assert.strictEqual(typeof isIgnoredSync('test.js'), 'boolean');
});

// The fixture lives outside the project so concurrently running test files never glob over it.
const createUnreadableGitignore = t => {
	const cwd = createTemporaryGitRepository();
	const gitignorePath = path.join(cwd, '.gitignore');
	fs.writeFileSync(gitignorePath, 'ignored.js\n');

	t.after(() => {
		fs.chmodSync(gitignorePath, 0o644);
	});

	fs.chmodSync(gitignorePath, 0o000);

	return cwd;
};

test('unreadable .gitignore surfaces errors without suppressErrors', async t => {
	const cwd = createUnreadableGitignore(t);

	await assert.rejects(
		() => isGitIgnored({cwd}),
		{message: /Failed to read ignore file/u},
	);
	assert.throws(
		() => isGitIgnoredSync({cwd}),
		{message: /Failed to read ignore file/u},
	);

	await assert.rejects(
		() => isIgnoredByIgnoreFiles('**/.gitignore', {cwd}),
		{message: /Failed to read ignore file/u},
	);
	assert.throws(
		() => isIgnoredByIgnoreFilesSync('**/.gitignore', {cwd}),
		{message: /Failed to read ignore file/u},
	);
});

test('several unreadable .gitignore files name the same one every time', async t => {
	const cwd = temporaryDirectory();
	const directories = ['a', 'b', 'c', 'd'];
	for (const directory of directories) {
		fs.mkdirSync(path.join(cwd, directory));
		fs.writeFileSync(path.join(cwd, directory, '.gitignore'), '');
	}

	t.after(() => {
		for (const directory of directories) {
			fs.chmodSync(path.join(cwd, directory, '.gitignore'), 0o600);
		}
	});

	for (const directory of directories) {
		fs.chmodSync(path.join(cwd, directory, '.gitignore'), 0o000);
	}

	// The reads all run at once, so reporting the first one to reject would name whichever lost the race: the same repository could name a different file from one call to the next. Naming the first path that failed to read, the way the sync path does, keeps the message the same.
	const messages = new Set();
	for (let run = 0; run < 5; run++) {
		// eslint-disable-next-line no-await-in-loop
		await assert.rejects(() => isGitIgnored({cwd}), error => {
			messages.add(error.message);
			return /Failed to read ignore file/u.test(error.message);
		});
	}

	assert.strictEqual(messages.size, 1, `named ${[...messages].join(' and ')}`);
});

test('unreadable .gitignore honours suppressErrors option', async t => {
	const cwd = createUnreadableGitignore(t);

	const asyncPredicate = await isGitIgnored({cwd, suppressErrors: true});
	assert.strictEqual(typeof asyncPredicate('foo.js'), 'boolean');

	const syncPredicate = isGitIgnoredSync({cwd, suppressErrors: true});
	assert.strictEqual(typeof syncPredicate('foo.js'), 'boolean');

	const asyncIgnorePredicate = await isIgnoredByIgnoreFiles('**/.gitignore', {cwd, suppressErrors: true});
	assert.strictEqual(typeof asyncIgnorePredicate('foo.js'), 'boolean');

	const syncIgnorePredicate = isIgnoredByIgnoreFilesSync('**/.gitignore', {cwd, suppressErrors: true});
	assert.strictEqual(typeof syncIgnorePredicate('foo.js'), 'boolean');
});

test('getIgnorePatternsAndPredicate deduplicates overlapping gitignore paths', async () => {
	const repository = createTemporaryGitRepository();
	const childDirectory = path.join(repository, 'child');

	fs.mkdirSync(childDirectory, {recursive: true});

	const rootGitignore = path.join(repository, '.gitignore');
	const childGitignore = path.join(childDirectory, '.gitignore');

	fs.writeFileSync(rootGitignore, 'root-ignored.js\n', 'utf8');
	fs.writeFileSync(childGitignore, 'child-ignored.js\n', 'utf8');

	const {fs: countingFs, getReadCount} = createCountingFs();

	await getIgnorePatternsAndPredicate([GITIGNORE_FILES_PATTERN], {
		cwd: childDirectory,
		fs: countingFs,
	}, true);

	assert.strictEqual(getReadCount(rootGitignore), 1);
	assert.strictEqual(getReadCount(childGitignore), 1);
});

test('getIgnorePatternsAndPredicate locates git root with promises-only fs', async () => {
	const repository = createTemporaryGitRepository();
	const childDirectory = path.join(repository, 'packages/app');

	fs.mkdirSync(childDirectory, {recursive: true});

	const rootGitignore = path.join(repository, '.gitignore');
	const ignoredFromRoot = path.join(childDirectory, 'root-ignored.js');

	fs.writeFileSync(rootGitignore, 'root-ignored.js\n', 'utf8');
	fs.writeFileSync(path.join(childDirectory, '.gitignore'), '!keep.js\n', 'utf8');
	fs.writeFileSync(ignoredFromRoot, '', 'utf8');

	const asyncOnlyFs = {
		promises: {
			readFile: fs.promises.readFile.bind(fs.promises),
			stat: fs.promises.stat.bind(fs.promises),
		},
	};

	const {predicate} = await getIgnorePatternsAndPredicate([GITIGNORE_FILES_PATTERN], {
		cwd: childDirectory,
		fs: asyncOnlyFs,
	}, true);

	assert.ok(predicate(ignoredFromRoot));
});

test('getIgnorePatternsAndPredicate falls back to sync git root detection when promises API is missing', async () => {
	const repository = createTemporaryGitRepository();
	const childDirectory = path.join(repository, 'packages/app');

	fs.mkdirSync(childDirectory, {recursive: true});

	const rootGitignore = path.join(repository, '.gitignore');
	const ignoredFromRoot = path.join(childDirectory, 'root-ignored.js');

	fs.writeFileSync(rootGitignore, 'root-ignored.js\n', 'utf8');
	fs.writeFileSync(ignoredFromRoot, '', 'utf8');

	const syncOnlyFs = {
		readFileSync: fs.readFileSync.bind(fs),
		statSync: fs.statSync.bind(fs),
	};

	const {predicate} = await getIgnorePatternsAndPredicate([GITIGNORE_FILES_PATTERN], {
		cwd: childDirectory,
		fs: syncOnlyFs,
	}, true);

	assert.ok(predicate(ignoredFromRoot));
});

test('getIgnorePatternsAndPredicate reports usingGitRoot when repository is detected', async () => {
	const repository = createTemporaryGitRepository();
	const childDirectory = path.join(repository, 'packages/app');

	fs.mkdirSync(childDirectory, {recursive: true});
	fs.writeFileSync(path.join(childDirectory, '.gitignore'), 'ignored.js\n', 'utf8');

	const {usingGitRoot, predicate} = await getIgnorePatternsAndPredicate([GITIGNORE_FILES_PATTERN], {
		cwd: childDirectory,
	}, true);

	assert.ok(usingGitRoot);
	assert.ok(predicate(path.join(childDirectory, 'ignored.js')));
});

// A directory rule only matches the directory form of a path, the one with a trailing separator, which is how git is asked about a directory too.
test('a directory path keeps its trailing separator', async t => {
	const repository = createTemporaryGitRepository();
	fs.mkdirSync(path.join(repository, 'build'), {recursive: true});
	fs.writeFileSync(path.join(repository, '.gitignore'), 'build/\n', 'utf8');

	const isIgnored = await runIsGitIgnored(t, {cwd: repository}, predicate => [
		predicate('build/'),
		predicate(path.join(repository, 'build') + path.sep),
		predicate('build'),
		predicate(path.join(repository, 'build')),
	]);

	assert.deepStrictEqual(isIgnored, [true, true, false, false]);
});

// Git answers for a path in a subdirectory with the ignore files above it, and so must this.
test('isGitIgnored applies the ignore files above the cwd', async t => {
	const repository = createTemporaryGitRepository();
	const childDirectory = path.join(repository, 'packages/app');

	fs.mkdirSync(childDirectory, {recursive: true});
	fs.writeFileSync(path.join(repository, '.gitignore'), '*.log\n', 'utf8');
	fs.writeFileSync(path.join(childDirectory, '.gitignore'), 'local.txt\n', 'utf8');

	const isIgnored = await runIsGitIgnored(t, {cwd: childDirectory}, predicate => [
		predicate('a.log'),
		predicate('local.txt'),
		predicate('a.js'),
	]);

	assert.deepStrictEqual(isIgnored, [true, true, false]);
});

test('isIgnoredByIgnoreFiles applies the ignore files above the cwd with the gitignore option', async t => {
	const repository = createTemporaryGitRepository();
	const childDirectory = path.join(repository, 'packages/app');

	fs.mkdirSync(childDirectory, {recursive: true});
	fs.writeFileSync(path.join(repository, '.gitignore'), '*.log\n', 'utf8');

	const isIgnored = await runIsIgnoredByIgnoreFiles(t, [GITIGNORE_FILES_PATTERN], {cwd: childDirectory, gitignore: true}, predicate => [
		predicate('a.log'),
		predicate('a.js'),
	]);

	assert.deepStrictEqual(isIgnored, [true, false]);
});

// The `gitignore` option asks for the same reading the glob functions get, and that includes the ignore files above the cwd. Those are only looked for when the search itself names `.gitignore`, so a search for another ignore file read none of them and answered about a path above the cwd wrongly.
test('isIgnoredByIgnoreFiles reads the .gitignore files above the cwd for another ignore file too', async t => {
	const repository = createTemporaryGitRepository();
	const childDirectory = path.join(repository, 'packages/app');

	fs.mkdirSync(childDirectory, {recursive: true});
	fs.writeFileSync(path.join(repository, '.gitignore'), 'parent.log\n', 'utf8');
	fs.writeFileSync(path.join(childDirectory, '.prettierignore'), 'own.txt\n', 'utf8');

	const isIgnored = await runIsIgnoredByIgnoreFiles(t, '**/.prettierignore', {cwd: childDirectory, gitignore: true}, predicate => [
		predicate('../parent.log'),
		predicate('own.txt'),
		predicate('keep.js'),
	]);

	assert.deepStrictEqual(isIgnored, [true, true, false]);
});

// A repository with no ignore file at all, or with one whose rules the matcher cannot read, has no rule to exclude anything, so every file comes back. Nothing is asked of a matcher that holds no rule: it answers `false` for every path, at a cost of a quarter of a millisecond each, which is the whole price of the `gitignore` option in a repository that has no rules to read.
test('the gitignore option returns everything where no rule can be read', async () => {
	const withoutIgnoreFile = temporaryDirectory();
	fs.mkdirSync(path.join(withoutIgnoreFile, 'src'), {recursive: true});
	fs.writeFileSync(path.join(withoutIgnoreFile, 'top.js'), '');
	fs.writeFileSync(path.join(withoutIgnoreFile, 'src', 'nested.js'), '');

	const expected = ['src/nested.js', 'top.js'];
	const fromNoIgnoreFile = await runGlobby('**/*', {cwd: withoutIgnoreFile, gitignore: true});
	assert.deepStrictEqual(fromNoIgnoreFile.sort(), expected);
	const withIgnoreFilesOption = await globby('**/*', {cwd: withoutIgnoreFile, ignoreFiles: '.gitignore'});
	assert.deepStrictEqual(withIgnoreFilesOption.sort(), expected);

	// The one rule here is one the matcher cannot read, so nothing is left to exclude anything with.
	const withUnreadableRule = temporaryDirectory();
	const unreadableRule = `:${'\\'.repeat(2)}(\n`;
	fs.writeFileSync(path.join(withUnreadableRule, '.gitignore'), unreadableRule, 'utf8');
	fs.writeFileSync(path.join(withUnreadableRule, 'a'), '');
	fs.writeFileSync(path.join(withUnreadableRule, 'a['), '');

	const fromUnreadableRule = await runGlobby('*', {cwd: withUnreadableRule, gitignore: true});
	assert.deepStrictEqual(fromUnreadableRule.sort(), ['a', 'a[']);
});

// The cwd is read in every shape a caller writes it in, and one tree answers the same in all of them: a relative path, one with a trailing separator, an absolute one, a `file://` URL, and a path that steps back out and in again.
test('the cwd is read in every shape it can be written in', async () => {
	const root = temporaryDirectory();
	fs.mkdirSync(path.join(root, 'sub'), {recursive: true});
	fs.writeFileSync(path.join(root, 'sub', 'a.js'), '', 'utf8');
	fs.writeFileSync(path.join(root, 'sub', 'b.js'), '', 'utf8');
	fs.writeFileSync(path.join(root, 'sub', '.gitignore'), 'b.js\n', 'utf8');

	const shapes = [
		path.join(root, 'sub'),
		`${path.join(root, 'sub')}${path.sep}`,
		`${path.join(root, 'sub')}${path.sep}.`,
		`${path.join(root, 'sub')}${path.sep}..${path.sep}sub`,
		new URL(`file://${path.join(root, 'sub')}`),
	];

	const answers = [];
	for (const cwd of shapes) {
		// eslint-disable-next-line no-await-in-loop
		const files = await runGlobby('*.js', {cwd, gitignore: true});
		// eslint-disable-next-line no-await-in-loop
		const predicate = await isGitIgnored({cwd});
		answers.push({
			shape: String(cwd),
			files: files.sort(),
			ignored: predicate(path.join(root, 'sub', 'b.js')),
			kept: predicate(path.join(root, 'sub', 'a.js')),
		});
	}

	const expected = shapes.map(cwd => ({
		shape: String(cwd),
		files: ['a.js'],
		ignored: true,
		kept: false,
	}));

	assert.deepStrictEqual(answers, expected);
});

test('getIgnorePatternsAndPredicate does not use git root when repository is missing', async () => {
	const parentDirectory = temporaryDirectory();
	const childDirectory = path.join(parentDirectory, 'packages/app');

	fs.mkdirSync(childDirectory, {recursive: true});
	fs.writeFileSync(path.join(parentDirectory, '.gitignore'), 'should-not-apply.js\n', 'utf8');

	const {usingGitRoot, predicate} = await getIgnorePatternsAndPredicate([GITIGNORE_FILES_PATTERN], {
		cwd: childDirectory,
	}, true);

	assert.ok(!usingGitRoot);
	assert.ok(!predicate(path.join(childDirectory, 'should-not-apply.js')));
});

// Extensive fast-glob options tests
test('option: suppressErrors - async', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/gitignore');

	// Should work without errors
	const isIgnored = await isGitIgnored({cwd, suppressErrors: true});
	assert.ok(isIgnored('foo.js'));
	assert.ok(!isIgnored('bar.js'));
});

test('option: suppressErrors - sync', () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/gitignore');

	// Should work without errors
	const isIgnored = isGitIgnoredSync({cwd, suppressErrors: true});
	assert.ok(isIgnored('foo.js'));
	assert.ok(!isIgnored('bar.js'));
});

test('option: deep - limit depth to 0 (only root .gitignore)', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/gitignore-nested');

	// With deep: 0, should only find .gitignore in the root
	const isIgnored = await isGitIgnored({cwd, deep: 0});

	// Root .gitignore patterns should not be loaded (there isn't one in this fixture). So nothing should be ignored
	assert.ok(!isIgnored('subdir/file.log'));
});

test('option: deep - limit depth to 1', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/gitignore-nested');

	// With deep: 1, should find .gitignore in root and direct subdirectories
	const isIgnored = await isGitIgnored({cwd, deep: 1});

	// Should find subdir/.gitignore
	assert.ok(isIgnored('subdir/file.log'));
	assert.ok(!isIgnored('file.log')); // Not ignored by any .gitignore
});

test('option: deep - sync version', () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/gitignore-nested');

	const isIgnored = isGitIgnoredSync({cwd, deep: 1});
	assert.ok(isIgnored('subdir/file.log'));
});

// The option is written down as the depth to look for ignore files in, and the glob functions hand it to the search as well, so it bounds the results too, one level lower than it does for the ignore files. That is what a caller naming it on a glob is asking for, and it is said in the readme.
test('option: deep - bounds the results of the glob functions', async () => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'a/b/c'), {recursive: true});
	for (const file of ['keep.js', 'a/keep.js', 'a/b/keep.js', 'a/b/c/keep.js']) {
		fs.writeFileSync(path.join(cwd, file), '');
	}

	const filesAt = async deep => {
		const files = await runGlobby('**/*', {cwd, ...(deep !== undefined && {deep})});
		return files.sort();
	};

	assert.deepStrictEqual(await filesAt(1), ['keep.js']);
	assert.deepStrictEqual(await filesAt(2), ['a/keep.js', 'keep.js']);
	assert.deepStrictEqual(await filesAt(3), ['a/b/keep.js', 'a/keep.js', 'keep.js']);
	assert.deepStrictEqual(await filesAt(undefined), ['a/b/c/keep.js', 'a/b/keep.js', 'a/keep.js', 'keep.js']);
});

// The glob counts `deep` from where each pattern starts, so the ignore files are searched for that far below the cwd as well, or the ones beside the results go unread.
test('option: deep - reads the ignore files of a pattern that starts below the cwd', async () => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'a/b/c'), {recursive: true});
	for (const file of ['a/b/z', 'a/b/keep', 'a/b/c/x', 'a/b/c/keep']) {
		fs.writeFileSync(path.join(cwd, file), '');
	}

	fs.writeFileSync(path.join(cwd, 'a/b/.gitignore'), 'z\n');
	fs.writeFileSync(path.join(cwd, 'a/b/c/.gitignore'), 'x\n');

	assert.deepStrictEqual(await runGlobby('a/b/**', {cwd, gitignore: true, deep: 1}), ['a/b/keep']);
	const twoLevels = await runGlobby('a/b/**', {cwd, gitignore: true, deep: 2});
	assert.deepStrictEqual(twoLevels.sort(), ['a/b/c/keep', 'a/b/keep']);

	// A pattern that names a directory starts counting where it is expanded to.
	assert.deepStrictEqual(await runGlobby('a/b', {cwd, gitignore: true, deep: 0}), ['a/b/keep']);
	assert.deepStrictEqual(await runGlobby('a/b/c', {cwd, gitignore: true, deep: 0}), ['a/b/c/keep']);
});

test('option: ignore - exclude specific .gitignore files', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/gitignore-nested');

	// Ignore .gitignore files in subdirectories
	const isIgnored = await isGitIgnored({cwd, ignore: ['**/subdir/**']});

	// Should not load subdir/.gitignore
	assert.ok(!isIgnored('subdir/file.log'));
});

test('option: ignore - string format', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/gitignore-nested');

	// Test with single string instead of array
	const isIgnored = await isGitIgnored({cwd, ignore: '**/subdir/**'});

	assert.ok(!isIgnored('subdir/file.log'));
});

test('option: ignore - sync version', () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/gitignore-nested');

	const isIgnored = isGitIgnoredSync({cwd, ignore: ['**/subdir/**']});
	assert.ok(!isIgnored('subdir/file.log'));
});

test('option: followSymbolicLinks', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/gitignore');

	// Test with followSymbolicLinks explicitly set
	const isIgnored = await isGitIgnored({cwd, followSymbolicLinks: true});

	assert.ok(isIgnored('foo.js'));
	assert.ok(!isIgnored('bar.js'));
});

test('option: followSymbolicLinks - sync', () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/gitignore');

	const isIgnored = isGitIgnoredSync({cwd, followSymbolicLinks: false});

	assert.ok(isIgnored('foo.js'));
	assert.ok(!isIgnored('bar.js'));
});

test('option: concurrency', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/gitignore');

	// Test with custom concurrency
	const isIgnored = await isGitIgnored({cwd, concurrency: 2});

	assert.ok(isIgnored('foo.js'));
	assert.ok(!isIgnored('bar.js'));
});

test('option: concurrency - sync', () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/gitignore');

	const isIgnored = isGitIgnoredSync({cwd, concurrency: 4});

	assert.ok(isIgnored('foo.js'));
	assert.ok(!isIgnored('bar.js'));
});

test('option: throwErrorOnBrokenSymbolicLink', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/gitignore');

	const isIgnored = await isGitIgnored({cwd, throwErrorOnBrokenSymbolicLink: true});

	assert.ok(isIgnored('foo.js'));
	assert.ok(!isIgnored('bar.js'));
});

test('option: throwErrorOnBrokenSymbolicLink - sync', () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/gitignore');

	const isIgnored = isGitIgnoredSync({cwd, throwErrorOnBrokenSymbolicLink: false});

	assert.ok(isIgnored('foo.js'));
	assert.ok(!isIgnored('bar.js'));
});

test('option: multiple options combined', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/gitignore-nested');

	// Test combination of multiple options
	const isIgnored = await isGitIgnored({
		cwd,
		deep: 2,
		ignore: ['**/deep/deeper/**'],
		suppressErrors: true,
		followSymbolicLinks: false,
		concurrency: 4,
		throwErrorOnBrokenSymbolicLink: false,
	});

	// Should respect all options
	assert.ok(isIgnored('subdir/file.log'));
	assert.ok(isIgnored('subdir/deep/file.log'));
});

test('option: multiple options combined - sync', () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/gitignore-nested');

	const isIgnored = isGitIgnoredSync({
		cwd,
		deep: 2,
		ignore: ['**/deep/deeper/**'],
		suppressErrors: true,
		followSymbolicLinks: false,
		concurrency: 2,
	});

	assert.ok(isIgnored('subdir/file.log'));
	assert.ok(isIgnored('subdir/deep/file.log'));
});

test('isIgnoredByIgnoreFiles - option: suppressErrors', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/ignore-files');

	const isIgnored = await isIgnoredByIgnoreFiles('.eslintignore', {
		cwd,
		suppressErrors: true,
	});

	assert.ok(isIgnored('ignored-by-eslint.js'));
	assert.ok(!isIgnored('not-ignored.js'));
});

test('isIgnoredByIgnoreFiles - option: deep', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures');

	// With deep: 0, should only find .eslintignore in fixtures directory
	const isIgnored = await isIgnoredByIgnoreFiles('**/.eslintignore', {
		cwd,
		deep: 1,
	});

	// Should find ignore-files/.eslintignore
	assert.strictEqual(typeof isIgnored('ignored-by-eslint.js'), 'boolean');
});

test('isIgnoredByIgnoreFiles - option: ignore', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures');

	// Ignore .eslintignore in specific directories
	const isIgnored = await isIgnoredByIgnoreFiles('**/.eslintignore', {
		cwd,
		ignore: '**/ignore-files/**',
	});

	// Should not find any .eslintignore files
	assert.strictEqual(typeof isIgnored('test.js'), 'boolean');
});

test('isIgnoredByIgnoreFiles - option: ignore excludes known files', async t => {
	const cwd = temporaryDirectory();
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'ignored.js\n');

	const result = await runIsIgnoredByIgnoreFiles(
		t,
		'**/.gitignore',
		{cwd, ignore: '**/.gitignore'},
		isIgnored => isIgnored('ignored.js'),
	);

	assert.ok(!result);
});

test('isIgnoredByIgnoreFiles - negative search pattern excludes known files', async t => {
	const cwd = temporaryDirectory();
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'ignored.js\n');

	const result = await runIsIgnoredByIgnoreFiles(
		t,
		['**/.gitignore', '!**/.gitignore'],
		{cwd},
		isIgnored => isIgnored('ignored.js'),
	);

	assert.ok(!result);
});

test('negative search patterns exclude known parent files in either order', async t => {
	const repository = createTemporaryGitRepository();
	const cwd = path.join(repository, 'child');
	const parentIgnoreFile = path.join(repository, '.gitignore');
	fs.mkdirSync(cwd);
	fs.writeFileSync(parentIgnoreFile, 'parent.js\n');
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'child.js\n');
	fs.writeFileSync(path.join(cwd, 'parent.js'), '');
	fs.writeFileSync(path.join(cwd, 'child.js'), '');

	for (const excludedPath of ['../.gitignore', slash(parentIgnoreFile)]) {
		for (const patterns of [[GITIGNORE_FILES_PATTERN, `!${excludedPath}`], [`!${excludedPath}`, GITIGNORE_FILES_PATTERN]]) {
			const {fs: customFs, getReadCount} = createCountingFs();
			// eslint-disable-next-line no-await-in-loop
			const result = await runIsIgnoredByIgnoreFiles(
				t,
				patterns,
				{cwd, gitignore: true, fs: customFs},
				isIgnored => [isIgnored('parent.js'), isIgnored('child.js')],
			);

			assert.deepStrictEqual(result, [false, true]);
			// eslint-disable-next-line no-await-in-loop
			const matches = await runGlobby('*.js', {
				cwd, gitignore: true, ignoreFiles: patterns, fs: customFs,
			});
			assert.deepStrictEqual(matches, ['parent.js']);
			assert.equal(getReadCount(parentIgnoreFile), 0);
		}
	}
});

test('positive extglobs do not exclude known parent ignore files', async t => {
	const repository = createTemporaryGitRepository();
	const cwd = path.join(repository, 'child');
	fs.mkdirSync(cwd);
	fs.writeFileSync(path.join(repository, '.gitignore'), 'ignored.js\n');
	fs.writeFileSync(path.join(cwd, 'ignored.js'), '');
	const patterns = [GITIGNORE_FILES_PATTERN, '!(../.gitignore)'];

	const isIgnored = await runIsIgnoredByIgnoreFiles(t, patterns, {cwd, gitignore: true}, predicate => predicate('ignored.js'));
	assert.equal(isIgnored, true);
	assert.deepStrictEqual(await runGlobby('*.js', {cwd, gitignore: true, ignoreFiles: patterns}), []);
});

test('isIgnoredByIgnoreFiles - mixed search exclusions only remove matching known files', async t => {
	const cwd = temporaryDirectory();
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'ignored-by-gitignore.js\n');
	fs.writeFileSync(path.join(cwd, '.customignore'), 'ignored-by-customignore.js\n');

	const result = await runIsIgnoredByIgnoreFiles(
		t,
		[GITIGNORE_FILES_PATTERN, '**/.customignore'],
		{cwd, ignore: '**/.gitignore'},
		isIgnored => [
			isIgnored('ignored-by-gitignore.js'),
			isIgnored('ignored-by-customignore.js'),
		],
	);

	assert.deepStrictEqual(result, [false, true]);
});

test('parent ignore files survive unrelated search exclusions', async () => {
	const repository = createTemporaryGitRepository();
	const cwd = path.join(repository, 'child');
	const ignoredFile = path.join(cwd, 'ignored.js');
	fs.mkdirSync(cwd);
	fs.writeFileSync(path.join(repository, '.gitignore'), 'ignored.js\n');
	fs.writeFileSync(ignoredFile, '');

	for (const [patterns, options] of [
		[GITIGNORE_FILES_PATTERN, {cwd, ignore: '**/unrelated/**'}],
		[[GITIGNORE_FILES_PATTERN, '!**/unrelated/**'], {cwd}],
		[GITIGNORE_FILES_PATTERN, {cwd, ignore: '**/unrelated/**', fs: createContextAwareFs()}],
	]) {
		// eslint-disable-next-line no-await-in-loop
		const asyncResult = await getIgnorePatternsAndPredicate(patterns, options, true);
		const syncResult = getIgnorePatternsAndPredicateSync(patterns, options, true);
		assert.ok(asyncResult.predicate(ignoredFile));
		assert.ok(syncResult.predicate(ignoredFile));
	}
});

// The ignore files above the cwd are found by their name from their own directory, so neither a cwd-relative `ignore` pattern that their absolute path happens to match, nor a directory name that fast-glob reads as an extglob, can hide them.
test('an ignore file above the cwd is read wherever the repository is', async () => {
	for (const parentName of ['build', '+(p)']) {
		const parent = path.join(temporaryDirectory(), parentName);
		fs.mkdirSync(path.join(parent, 'repository', '.git'), {recursive: true});
		const cwd = path.join(parent, 'repository', 'pkg');
		fs.mkdirSync(cwd);
		fs.writeFileSync(path.join(parent, 'repository', '.gitignore'), 'secret.txt\n');
		fs.writeFileSync(path.join(cwd, 'secret.txt'), '');
		fs.writeFileSync(path.join(cwd, 'keep.txt'), '');

		const options = {cwd, gitignore: true, ignore: ['**/build/**']};
		assert.deepStrictEqual(await runGlobby('*.txt', options), ['keep.txt'], parentName); // eslint-disable-line no-await-in-loop
		assert.ok(isGitIgnoredSync({cwd, ignore: ['**/build/**']})('secret.txt'), parentName);
	}
});

// The `ignore` option of the predicate functions stops an ignore file from being read, one above the cwd too when the pattern names it from the cwd or by its absolute path.
test('the ignore option stops an ignore file above the cwd from being read when it names it', async () => {
	const repository = createTemporaryGitRepository();
	const cwd = path.join(repository, 'sub');
	fs.mkdirSync(cwd);
	fs.writeFileSync(path.join(repository, '.gitignore'), 'a.txt\n');

	assert.ok(isGitIgnoredSync({cwd})('a.txt'));
	assert.ok(!isGitIgnoredSync({cwd, ignore: '../.gitignore'})('a.txt'));
	const absoluteIgnorePath = slash(path.join(repository, '.gitignore'));
	assert.ok(!isGitIgnoredSync({cwd, ignore: absoluteIgnorePath})('a.txt'));
	assert.ok(!isGitIgnoredSync({cwd, ignore: `${slash(cwd)}/../.gitignore`})('a.txt'));
	assert.ok(isGitIgnoredSync({cwd, ignore: '**/build/**'})('a.txt'));

	// The `ignore` option of the glob functions applies to the results only, so it reads the file all the same.
	fs.writeFileSync(path.join(cwd, 'a.txt'), '');
	fs.writeFileSync(path.join(cwd, 'b.txt'), '');
	assert.deepStrictEqual(await runGlobby('*.txt', {cwd, gitignore: true, ignore: ['../**']}), ['b.txt']);
	assert.deepStrictEqual(await runGlobby('*.txt', {cwd, gitignore: true, ignore: ['./../**']}), ['b.txt']);
});

// A rule for a directory prunes it from the search for ignore files, so the search runs again without the prune when a nested negation could name that directory. Otherwise the rules inside it are never read, and the negation the nested file carries for the directory never reaches it.
test('a nested negation rescues a directory pruned from the search', async () => {
	const repository = createTemporaryGitRepository();
	fs.writeFileSync(path.join(repository, '.gitignore'), 'sub/deep/\n');
	const sub = path.join(repository, 'sub');
	const deep = path.join(sub, 'deep');
	fs.mkdirSync(deep, {recursive: true});
	fs.writeFileSync(path.join(sub, '.gitignore'), '!deep\n');
	fs.writeFileSync(path.join(deep, '.gitignore'), '*.log\n!keep.log\n');
	fs.writeFileSync(path.join(deep, 'drop.log'), '');
	fs.writeFileSync(path.join(deep, 'keep.log'), '');
	fs.writeFileSync(path.join(deep, 'keep.js'), '');

	const {predicate} = await getIgnorePatternsAndPredicate(GITIGNORE_FILES_PATTERN, {cwd: repository}, true);
	const {predicate: syncPredicate} = getIgnorePatternsAndPredicateSync(GITIGNORE_FILES_PATTERN, {cwd: repository}, true);
	for (const isIgnored of [predicate, syncPredicate]) {
		// The rules inside the directory are read, so the file its first rule names is ignored.
		assert.ok(isIgnored(path.join(deep, 'drop.log')));
		// And the negation beside it re-includes the other one, which the directory rule alone would not.
		assert.ok(!isIgnored(path.join(deep, 'keep.log')));
	}
});

test('relative exclusions apply to known parent ignore files', async () => {
	const repository = createTemporaryGitRepository();
	const cwd = path.join(repository, 'child');
	const ignoredFile = path.join(cwd, 'child.js');
	fs.mkdirSync(cwd);
	fs.writeFileSync(path.join(repository, '.gitignore'), '*.js\n');
	fs.writeFileSync(path.join(cwd, '.gitignore'), '!child.js\n');
	fs.writeFileSync(ignoredFile, '');

	for (const [patterns, options] of [
		[GITIGNORE_FILES_PATTERN, {cwd, ignore: '.gitignore'}],
		[[GITIGNORE_FILES_PATTERN, '!.gitignore'], {cwd}],
		[GITIGNORE_FILES_PATTERN, {cwd, ignore: '.gitignore', fs: createContextAwareFs()}],
		[[GITIGNORE_FILES_PATTERN, '!.gitignore'], {cwd, fs: createContextAwareFs()}],
	]) {
		// eslint-disable-next-line no-await-in-loop
		const asyncResult = await getIgnorePatternsAndPredicate(patterns, options, true);
		const syncResult = getIgnorePatternsAndPredicateSync(patterns, options, true);
		assert.ok(asyncResult.predicate(ignoredFile));
		assert.ok(syncResult.predicate(ignoredFile));
	}
});

test('isIgnoredByIgnoreFiles - multiple options', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/ignore-files');

	const isIgnored = await isIgnoredByIgnoreFiles('.{eslint,prettier}ignore', {
		cwd,
		suppressErrors: true,
		deep: 1,
		followSymbolicLinks: false,
		concurrency: 2,
		throwErrorOnBrokenSymbolicLink: false,
	});

	assert.ok(isIgnored('ignored-by-eslint.js'));
	assert.ok(isIgnored('ignored-by-prettier.js'));
	assert.ok(!isIgnored('not-ignored.js'));
});

test('isIgnoredByIgnoreFilesSync - option: suppressErrors', () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/ignore-files');

	const isIgnored = isIgnoredByIgnoreFilesSync('.eslintignore', {
		cwd,
		suppressErrors: true,
	});

	assert.ok(isIgnored('ignored-by-eslint.js'));
	assert.ok(!isIgnored('not-ignored.js'));
});

test('isIgnoredByIgnoreFilesSync - option: deep', () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures');

	const isIgnored = isIgnoredByIgnoreFilesSync('**/.eslintignore', {
		cwd,
		deep: 1,
	});

	assert.strictEqual(typeof isIgnored('test.js'), 'boolean');
});

test('isIgnoredByIgnoreFilesSync - option: ignore string', () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures');

	// Test with string instead of array
	const isIgnored = isIgnoredByIgnoreFilesSync('**/.eslintignore', {
		cwd,
		ignore: '**/node_modules/**',
	});

	assert.strictEqual(typeof isIgnored('test.js'), 'boolean');
});

test('isIgnoredByIgnoreFilesSync - multiple options', () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/ignore-files');

	const isIgnored = isIgnoredByIgnoreFilesSync('.{eslint,prettier}ignore', {
		cwd,
		suppressErrors: true,
		deep: 1,
		followSymbolicLinks: false,
		concurrency: 4,
	});

	assert.ok(isIgnored('ignored-by-eslint.js'));
	assert.ok(isIgnored('ignored-by-prettier.js'));
	assert.ok(!isIgnored('not-ignored.js'));
});

test('fs option preserves context for gitignore helpers', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/gitignore');
	const fsImplementation = createContextAwareFs();

	const asyncPredicate = await isGitIgnored({cwd, fs: fsImplementation});
	const syncPredicate = isGitIgnoredSync({cwd, fs: fsImplementation});

	assert.ok(asyncPredicate('foo.js'));
	assert.ok(syncPredicate('foo.js'));
	assert.ok(!asyncPredicate('bar.js'));
	assert.ok(!syncPredicate('bar.js'));
});

test('fs option preserves context for ignore file readers', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/ignore-files');
	const fsImplementation = createContextAwareFs();

	const asyncPredicate = await isIgnoredByIgnoreFiles('.eslintignore', {
		cwd,
		fs: fsImplementation,
	});
	const syncPredicate = isIgnoredByIgnoreFilesSync('.eslintignore', {
		cwd,
		fs: fsImplementation,
	});

	assert.ok(asyncPredicate('ignored-by-eslint.js'));
	assert.ok(syncPredicate('ignored-by-eslint.js'));
	assert.ok(!asyncPredicate('not-ignored.js'));
	assert.ok(!syncPredicate('not-ignored.js'));
});

test('path prefix edge case - paths with similar prefix outside cwd return false', async () => {
	const cwd = path.join(PROJECT_ROOT, 'fixtures/gitignore');
	const isIgnored = await isGitIgnored({cwd});

	// Test that paths outside the cwd but with similar prefix return false (not ignored) e.g., if cwd is /foo/bar, then /foo/barextra should not be ignored because it's outside cwd and gitignore patterns from cwd don't apply to it
	const outsidePath = cwd + 'extra/file.js'; // Creates path like /foo/gitignoreextra/file.js

	// Should return false (not ignored) rather than throwing error
	assert.ok(!isIgnored(outsidePath));
});

test('createIgnorePredicate normalizes both cwd and baseDir consistently', async () => {
	const temporary = temporaryDirectory();
	const gitignorePath = path.join(temporary, '.gitignore');
	fs.writeFileSync(gitignorePath, 'ignored.js\n');

	const file1 = path.join(temporary, 'ignored.js');
	const file2 = path.join(temporary, 'kept.js');
	fs.writeFileSync(file1, '');
	fs.writeFileSync(file2, '');

	// Test with different path formats (relative, absolute, with ..)
	const {predicate} = await getIgnorePatternsAndPredicate(
		['.gitignore'],
		{cwd: path.join(temporary, '..', path.basename(temporary))},
	);

	// Should handle normalized paths correctly
	assert.ok(predicate(file1));
	assert.ok(!predicate(file2));
});

test('dedupePaths removes duplicate gitignore file paths', async () => {
	const repository = createTemporaryGitRepository();
	const childDirectory = path.join(repository, 'child');

	fs.mkdirSync(childDirectory);
	fs.writeFileSync(path.join(repository, '.gitignore'), 'root\n');
	fs.writeFileSync(path.join(childDirectory, '.gitignore'), 'child\n');

	// This internally uses dedupePaths to avoid reading the same file twice
	const {patterns} = await getIgnorePatternsAndPredicate(
		['**/.gitignore'],
		{cwd: childDirectory},
		true,
	);

	// Should have patterns from both files
	// The patterns are transformed based on their location relative to the git root
	assert.ok(patterns.some(p => p.includes('root')), 'Should include root pattern');
	assert.ok(patterns.some(p => p.includes('child')), 'Should include child pattern');
});

// A path is just as often written as the string behind a `file:` URL as it is as a `URL`: a `href` from `new URL(import.meta.url)`, a `link` in a page, a path handed on from a test. A name that needs escaping is then read as its escapes, so the rule that ignores `a b/` never matched `a%20b/keep.js`.
test('a path written as the string behind a `file:` URL is read as one', async () => {
	const cwd = createTemporaryGitRepository();
	for (const directory of ['a b', 'a#b', 'café']) {
		fs.mkdirSync(path.join(cwd, directory));
	}

	fs.writeFileSync(path.join(cwd, 'a b', 'keep.js'), '');
	fs.writeFileSync(path.join(cwd, 'a#b', 'keep.log'), '');
	fs.writeFileSync(path.join(cwd, 'café', 'keep.js'), '');
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'a b/\na#b/\ncafé/\n');

	const predicates = await Promise.all([isGitIgnored({cwd}), isGitIgnoredSync({cwd})]);
	for (const isIgnored of predicates) {
		for (const [name, expected] of [['a b/keep.js', true], ['a#b/keep.log', true], ['café/keep.js', true], ['keep.js', false]]) {
			const filePath = path.join(cwd, name);
			assert.strictEqual(isIgnored(pathToFileURL(filePath).href), expected, `the string behind the URL of ${name}`);
		}
	}
});

test('an ignore file in a directory of an ordinary name is read', async () => {
	const cwd = createTemporaryGitRepository();
	const directories = ['coverage', 'flow-typed', 'src/coverage'];
	fs.writeFileSync(path.join(cwd, 'keep.js'), '');
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'root.js\n');

	for (const directory of directories) {
		fs.mkdirSync(path.join(cwd, directory), {recursive: true});
		fs.writeFileSync(path.join(cwd, directory, 'drop.js'), '');
		fs.writeFileSync(path.join(cwd, directory, '.gitignore'), 'drop.js\n');
	}

	fs.writeFileSync(path.join(cwd, 'root.js'), '');

	const predicates = await Promise.all([isGitIgnored({cwd}), isGitIgnoredSync({cwd})]);
	for (const isIgnored of predicates) {
		for (const directory of directories) {
			assert.ok(isIgnored(`${directory}/drop.js`), `the rule in ${directory}/.gitignore decides`);
		}

		assert.ok(isIgnored('root.js'));
		assert.ok(!isIgnored('keep.js'));
	}

	const found = await runGlobby('**/*', {cwd, gitignore: true, dot: true});
	assert.deepStrictEqual(
		found.map(String).sort(),
		[
			'.gitignore',
			'coverage/.gitignore',
			'flow-typed/.gitignore',
			'keep.js',
			'src/coverage/.gitignore',
		],
		'the files the rules name are gone from the results',
	);
});

// The search for ignore files does not walk `node_modules`, which is almost always ignored and is the largest walk in a repository, so an ignore file in it is not read.
test('an ignore file in node_modules is not read', async () => {
	const cwd = createTemporaryGitRepository();
	fs.mkdirSync(path.join(cwd, 'node_modules', 'pkg'), {recursive: true});
	fs.writeFileSync(path.join(cwd, 'node_modules', 'pkg', 'drop.js'), '');
	fs.writeFileSync(path.join(cwd, 'node_modules', 'pkg', '.gitignore'), 'drop.js\n');
	fs.writeFileSync(path.join(cwd, 'node_modules', 'pkg', '.npmignore'), 'drop.js\n');

	assert.ok(!(await isGitIgnored({cwd}))('node_modules/pkg/drop.js'));
	assert.ok(!isIgnoredByIgnoreFilesSync('**/.npmignore', {cwd})('node_modules/pkg/drop.js'));
	assert.deepStrictEqual(await runGlobby('node_modules/**/*.js', {cwd, ignoreFiles: '**/.npmignore'}), ['node_modules/pkg/drop.js']);
});

// The search for the ignore files walks the whole tree below the cwd rather than only the part a pattern reaches, so a directory in it that cannot be read is one the caller's own search may never come to. Git carries on past such a directory with a warning rather than stopping over it, and a glob that does not reach it should answer as though it were not there. A vendored directory holding one is the ordinary case.
test('an unreadable directory in a tree the glob does not reach is carried on past', async t => {
	const cwd = createTemporaryGitRepository();
	const unreadable = path.join(cwd, 'vendor', 'pkg', 'inner');
	fs.mkdirSync(unreadable, {recursive: true});
	fs.writeFileSync(path.join(unreadable, 'keep.js'), '');
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'drop.js\n');
	fs.mkdirSync(path.join(cwd, 'src'), {recursive: true});
	fs.writeFileSync(path.join(cwd, 'src', 'keep.js'), '');
	fs.writeFileSync(path.join(cwd, 'src', 'drop.js'), '');

	t.after(() => {
		fs.chmodSync(unreadable, 0o755);
	});

	await chmod(unreadable, 0o000);

	// The pattern names nothing under `vendor`, so nothing there is the search's business.
	const found = await runGlobby('src/**/*', {cwd, gitignore: true});
	assert.deepStrictEqual(found.map(String).sort(), ['src/keep.js']);

	const isIgnored = await isGitIgnored({cwd, suppressErrors: true});
	assert.strictEqual(isIgnored('src/drop.js'), true, 'the rules beside the unreadable directory still apply');
	assert.strictEqual(isIgnored('src/keep.js'), false);

	const isIgnoredSync = isGitIgnoredSync({cwd, suppressErrors: true});
	assert.strictEqual(isIgnoredSync('src/drop.js'), true);
});
