import process from 'node:process';
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {temporaryDirectory} from 'tempy';
import {
	convertPathToPattern,
	generateGlobTasks,
	generateGlobTasksSync,
} from '../index.js';
import {
	getPathValues,
	isUnique,
} from './_utilities.js';

const cwdDirectoryError = {message: /The `cwd` option must be a path to a directory, got:/u};

const runGenerateGlobTasks = async (t, patterns, options) => {
	const promiseResult = await generateGlobTasks(patterns, options);
	const syncResult = generateGlobTasksSync(patterns, options);

	assert.deepStrictEqual(
		promiseResult,
		syncResult,
		'generateGlobTasksSync() result is different than generateGlobTasks()',
	);

	return promiseResult;
};

const getTasks = async (t, inputPatterns, options) => {
	const tasks = await runGenerateGlobTasks(t, inputPatterns, options);
	return tasks.map(({patterns, options: {ignore}}) => ({patterns, ignore}));
};

test('generateGlobTasks', async t => {
	const tasks = await runGenerateGlobTasks(t, ['*.tmp', '!b.tmp'], {ignore: ['c.tmp']});

	assert.strictEqual(tasks.length, 1);
	assert.deepStrictEqual(tasks[0].patterns, ['*.tmp']);
	assert.deepStrictEqual(tasks[0].options.ignore, ['c.tmp', 'b.tmp']);
	await generateGlobTasks('*');
	generateGlobTasksSync('*');
});

test('throws when specifying a file as cwd', async () => {
	for (const file of getPathValues(path.resolve('fixtures/gitignore/bar.js'))) {
		// eslint-disable-next-line no-await-in-loop
		await assert.rejects(generateGlobTasks('*', {cwd: file}), cwdDirectoryError);
		assert.throws(() => generateGlobTasksSync('*', {cwd: file}), cwdDirectoryError);
	}
});

test('cwd', async t => {
	const cwd = process.cwd();
	for (const cwdDirectory of getPathValues(cwd)) {
		// eslint-disable-next-line no-await-in-loop
		const [task] = await runGenerateGlobTasks(t, ['*'], {cwd: cwdDirectory});
		assert.strictEqual(task.options.cwd, cwd);
	}
});

test('expandDirectories option', async t => {
	{
		const tasks = await runGenerateGlobTasks(t, ['fixtures'], {ignore: ['fixtures/negative']});
		assert.strictEqual(tasks.length, 1);
		// The directory that was expanded is searched for as well, since `fixtures/**` names what is below it and not `fixtures` itself.
		assert.deepStrictEqual(tasks[0].patterns, ['fixtures', 'fixtures/**']);
		assert.deepStrictEqual(tasks[0].options.ignore, ['fixtures/negative', 'fixtures/negative/**']);
	}

	{
		// Disabling expansion keeps both the positive patterns and the exclusions as written.
		const tasks = await runGenerateGlobTasks(t, ['fixtures'], {ignore: ['fixtures/negative'], expandDirectories: false});
		assert.strictEqual(tasks.length, 1);
		assert.deepStrictEqual(tasks[0].patterns, ['fixtures']);
		assert.deepStrictEqual(tasks[0].options.ignore, ['fixtures/negative']);
	}

	{
		const tasks = await runGenerateGlobTasks(t, ['fixtures'], {expandDirectories: ['a*', 'b*']});
		assert.strictEqual(tasks.length, 1);
		assert.deepStrictEqual(tasks[0].patterns, ['fixtures/**/a*', 'fixtures/**/b*']);
		assert.deepStrictEqual(tasks[0].options.ignore, []);
	}

	{
		const tasks = await runGenerateGlobTasks(t, ['fixtures'], {
			expandDirectories: {
				files: ['a', 'b*'],
				extensions: ['tmp', 'txt'],
			},
			ignore: ['**/b.tmp'],
		});
		assert.strictEqual(tasks.length, 1);
		assert.deepStrictEqual(tasks[0].patterns, ['fixtures/**/a.{tmp,txt}', 'fixtures/**/b*.{tmp,txt}']);
		assert.deepStrictEqual(tasks[0].options.ignore, ['**/b.tmp']);
	}
});

test('adjust ignore patterns when expandDirectories is false', async t => {
	const tasks = await runGenerateGlobTasks(t, ['../**'], {
		ignore: ['**/node_modules/**'],
		expandDirectories: false,
	});

	assert.deepStrictEqual(tasks[0].options.ignore, ['../**/node_modules/**']);
});

test('task expansion keeps exclusions separate across pattern groups and calls', async t => {
	const inputPatterns = Object.freeze(['../**/*.js', '!**/drop.js', '**/*.js']);
	const options = Object.freeze({ignore: Object.freeze(['**/skip.js']), expandDirectories: false});
	const [first, second] = await Promise.all([
		runGenerateGlobTasks(t, inputPatterns, options),
		runGenerateGlobTasks(t, inputPatterns, options),
	]);
	const expected = [
		{patterns: ['../**/*.js'], ignore: ['../**/skip.js', '../**/drop.js']},
		{patterns: ['**/*.js'], ignore: ['**/skip.js']},
	];
	assert.deepStrictEqual(first.map(({patterns, options: {ignore}}) => ({patterns, ignore})), expected);
	assert.deepStrictEqual(second, first);
	first[0].options.ignore.push('extra.js');
	assert.deepStrictEqual(first[1].options.ignore, ['**/skip.js']);
	assert.deepStrictEqual(second[0].options.ignore, expected[0].ignore);
});

test('an absolute exclusion stays absolute when the static positive prefix resolves to the filesystem root', async t => {
	const cwd = temporaryDirectory();
	t.after(() => {
		fs.rmSync(cwd, {recursive: true, force: true});
	});
	const excluded = convertPathToPattern(path.join(cwd, 'drop.js'));
	const tasks = await runGenerateGlobTasks(t, ['/./**/*.js', `!${excluded}`], {cwd, expandDirectories: false});
	assert.deepStrictEqual(tasks[0].patterns, ['/./**/*.js']);
	assert.deepStrictEqual(tasks[0].options.ignore, [excluded]);
});

test('combine tasks', async t => {
	assert.deepStrictEqual(
		await getTasks(t, ['a', 'b']),
		[{patterns: ['a', 'b'], ignore: []}],
	);

	assert.deepStrictEqual(
		await getTasks(t, ['!a', 'b']),
		[{patterns: ['b'], ignore: []}],
	);

	assert.deepStrictEqual(
		await getTasks(t, ['!a']),
		[{patterns: ['**/*'], ignore: ['a']}],
	);

	assert.deepStrictEqual(
		await getTasks(t, ['a', 'b', '!c', '!d']),
		[{patterns: ['a', 'b'], ignore: ['c', 'd']}],
	);

	assert.deepStrictEqual(
		await getTasks(t, ['a', 'b', '!c', '!d', 'e']),
		[
			{patterns: ['a', 'b'], ignore: ['c', 'd']},
			{patterns: ['e'], ignore: []},
		],
	);

	assert.deepStrictEqual(
		await getTasks(t, ['a', 'b', '!c', 'd', 'e', '!f', '!g', 'h']),
		[
			{patterns: ['a', 'b'], ignore: ['c', 'f', 'g']},
			{patterns: ['d', 'e'], ignore: ['f', 'g']},
			{patterns: ['h'], ignore: []},
		],
	);
});

test('long exclusion lists preserve task groups and exclusion order', async t => {
	const exclusions = Array.from({length: 2000}, (_, index) => `!missing-${index}.js`);
	const tasks = await getTasks(t, ['*.js', ...exclusions, 'keep.js', '!last.js']);

	assert.deepStrictEqual(tasks, [
		{patterns: ['*.js'], ignore: [...exclusions.map(pattern => pattern.slice(1)), 'last.js']},
		{patterns: ['keep.js'], ignore: ['last.js']},
	]);
});

test('random patterns', async t => {
	for (let iteration = 0; iteration < 500; iteration++) {
		const positivePatterns = [];
		const negativePatterns = [];
		const negativePatternsAtStart = [];

		const inputPatterns = Array.from({length: 1 + Math.floor(Math.random() * 20)}, (_, index) => {
			const isNegative = Math.random() > 0.5;
			let pattern = String(index + 1);
			if (isNegative) {
				negativePatterns.push(pattern);

				if (positivePatterns.length === 0) {
					negativePatternsAtStart.push(pattern);
				}

				pattern = `!${pattern}`;
			} else {
				positivePatterns.push(pattern);
			}

			return pattern;
		});

		// eslint-disable-next-line no-await-in-loop
		const tasks = await getTasks(t, inputPatterns);
		const patternsToDebug = JSON.stringify(inputPatterns);

		assert.ok(
			tasks.length <= negativePatterns.length - negativePatternsAtStart.length + 1,
			`Unexpected tasks: ${patternsToDebug}`,
		);

		for (const [index, {patterns, ignore}] of tasks.entries()) {
			assert.notStrictEqual(
				patterns.length,
				0,
				`Unexpected empty patterns: ${patternsToDebug}`,
			);

			assert.ok(
				isUnique(patterns),
				`patterns should be unique: ${patternsToDebug}`,
			);

			assert.ok(
				isUnique(ignore),
				`ignore should be unique: ${patternsToDebug}`,
			);

			if (index !== 0 && ignore.length > 0) {
				assert.deepStrictEqual(
					tasks[index - 1].ignore.slice(-ignore.length),
					ignore,
					`Unexpected ignore: ${patternsToDebug}`,
				);
			}
		}

		const allPatterns = tasks.flatMap(({patterns}) => patterns);
		const allIgnore = tasks.flatMap(({ignore}) => ignore);

		// When there are only negative patterns, we auto-add '**/*' as a positive pattern
		const isNegationOnly = positivePatterns.length === 0 && negativePatterns.length > 0;
		const expectedPatternCount = isNegationOnly ? 1 : positivePatterns.length;

		assert.strictEqual(
			new Set(allPatterns).size,
			expectedPatternCount,
			`positive patterns should be in patterns: ${patternsToDebug}`,
		);

		// When there are only negative patterns, all of them go into ignore (including negativePatternsAtStart). Otherwise, negativePatternsAtStart are discarded
		const expectedIgnoreCount = isNegationOnly
			? negativePatterns.length
			: negativePatterns.length - negativePatternsAtStart.length;

		assert.strictEqual(
			new Set(allIgnore).size,
			expectedIgnoreCount,
			`negative patterns should be in ignore: ${patternsToDebug}`,
		);
	}
});

// Test for https://github.com/sindresorhus/globby/issues/147
test('expandDirectories should work with globstar prefix', async t => {
	const cwd = temporaryDirectory();
	const filePath = path.join(cwd, 'a', 'b');
	fs.mkdirSync(filePath, {recursive: true});
	const tasks = await runGenerateGlobTasks(t, ['**/b'], {cwd});
	assert.strictEqual(tasks.length, 1);
	assert.deepStrictEqual(tasks[0].patterns, ['**/b', '**/b/**']);
});

test('expandDirectories should not expand invalid globstar patterns', async t => {
	const cwd = temporaryDirectory();
	const filePath = path.join(cwd, 'a', 'b');
	fs.mkdirSync(filePath, {recursive: true});

	// Test patterns that should NOT be expanded
	const invalidPatterns = [
		'**/b.txt', // File pattern with extension
		'**/*', // Wildcard pattern
		'**', // Just globstar
		'**/b/c', // Path with slash
		'**/b?', // Question mark wildcard
		'**/b[abc]', // Bracket wildcard
	];

	for (const pattern of invalidPatterns) {
		// eslint-disable-next-line no-await-in-loop
		const tasks = await runGenerateGlobTasks(t, [pattern], {cwd});
		assert.strictEqual(tasks.length, 1, `Pattern ${pattern} should not be expanded`);
		assert.deepStrictEqual(tasks[0].patterns, [pattern], `Pattern ${pattern} should remain unchanged`);
	}
});

test('expandDirectories should work with globstar in middle of pattern', async t => {
	const cwd = temporaryDirectory();

	// Create nested directory structure
	fs.mkdirSync(path.join(cwd, 'src', 'components', 'button'), {recursive: true});
	fs.mkdirSync(path.join(cwd, 'lib', 'utils', 'button'), {recursive: true});

	// Test patterns with globstar not at the start
	const validPatterns = [
		{pattern: 'src/**/button', expected: 'src/**/button/**'},
		{pattern: 'lib/**/button', expected: 'lib/**/button/**'},
		{pattern: 'src/components/**/button', expected: 'src/components/**/button/**'},
	];

	for (const {pattern, expected} of validPatterns) {
		// eslint-disable-next-line no-await-in-loop
		const tasks = await runGenerateGlobTasks(t, [pattern], {cwd});
		assert.strictEqual(tasks.length, 1, `Pattern ${pattern} should generate one task`);
		assert.deepStrictEqual(tasks[0].patterns, [pattern, expected], `Pattern ${pattern} should expand to ${expected}`);
	}

	// Test patterns that should NOT be expanded (even with globstar in middle)
	const invalidMiddlePatterns = [
		'src/**/button.js', // File extension
		'src/**/*', // Wildcard after globstar
		'src/**/button/index', // Additional path after globstar directory
		'src/**/button?', // Question mark wildcard
	];

	for (const pattern of invalidMiddlePatterns) {
		// eslint-disable-next-line no-await-in-loop
		const tasks = await runGenerateGlobTasks(t, [pattern], {cwd});
		assert.strictEqual(tasks.length, 1, `Pattern ${pattern} should not be expanded`);
		assert.deepStrictEqual(tasks[0].patterns, [pattern], `Pattern ${pattern} should remain unchanged`);
	}
});

test('expandDirectories critical edge cases', async t => {
	const cwd = temporaryDirectory();

	// Create test directories with various edge case names
	fs.mkdirSync(path.join(cwd, '.git'), {recursive: true});
	fs.mkdirSync(path.join(cwd, '.vscode'), {recursive: true});
	fs.mkdirSync(path.join(cwd, 'node.js'), {recursive: true}); // Directory that looks like a file
	fs.mkdirSync(path.join(cwd, 'build-output'), {recursive: true}); // Hyphens
	fs.mkdirSync(path.join(cwd, 'test_files'), {recursive: true}); // Underscores
	fs.mkdirSync(path.join(cwd, 'v1.0.0'), {recursive: true}); // Dots in name
	fs.mkdirSync(path.join(cwd, '文件夹'), {recursive: true}); // Unicode Chinese
	fs.mkdirSync(path.join(cwd, 'café'), {recursive: true}); // Unicode accents
	fs.mkdirSync(path.join(cwd, '@scope'), {recursive: true}); // Npm scope style

	// Test hidden directories (should expand - they're valid directory names)
	const hiddenDirectoryPatterns = [
		{pattern: '**/.git', expected: '**/.git/**'},
		{pattern: '**/.vscode', expected: '**/.vscode/**'},
	];

	for (const {pattern, expected} of hiddenDirectoryPatterns) {
		// eslint-disable-next-line no-await-in-loop
		const tasks = await runGenerateGlobTasks(t, [pattern], {cwd});
		assert.strictEqual(tasks.length, 1, `Hidden directory pattern ${pattern} should generate one task`);
		assert.deepStrictEqual(tasks[0].patterns, [pattern, expected], `Hidden directory ${pattern} should expand to ${expected}`);
	}

	// Test directories that look like files. Dot-prefixed names expand even when they contain another dot.
	const ambiguousPatterns = [
		{pattern: '**/node.js', expected: '**/node.js', shouldExpand: false}, // Has .js extension
		{pattern: '**/.config.json', expected: '**/.config.json/**', shouldExpand: true}, // Leading dot, has extension
		{pattern: '**/.config', expected: '**/.config/**', shouldExpand: true}, // Leading dot, no extension
		{pattern: '**/build-output', expected: '**/build-output/**', shouldExpand: true}, // Hyphens OK
		{pattern: '**/test_files', expected: '**/test_files/**', shouldExpand: true}, // Underscores OK
		{pattern: '**/v1.0.0', expected: '**/v1.0.0', shouldExpand: false}, // Has extension .0
		{pattern: '**/@scope', expected: '**/@scope/**', shouldExpand: true}, // Special chars OK
	];

	for (const {pattern, expected, shouldExpand} of ambiguousPatterns) {
		// eslint-disable-next-line no-await-in-loop
		const tasks = await runGenerateGlobTasks(t, [pattern], {cwd});
		const message = shouldExpand ? 'should expand' : 'should not expand';
		assert.deepStrictEqual(tasks[0].patterns, shouldExpand ? [pattern, expected] : [expected], `Pattern ${pattern} ${message}`);
	}

	// Test Unicode directory names (should expand)
	const unicodePatterns = [
		{pattern: '**/文件夹', expected: '**/文件夹/**'}, // Chinese
		{pattern: '**/café', expected: '**/café/**'}, // French accents
	];

	for (const {pattern, expected} of unicodePatterns) {
		// eslint-disable-next-line no-await-in-loop
		const tasks = await runGenerateGlobTasks(t, [pattern], {cwd});
		assert.deepStrictEqual(tasks[0].patterns, [pattern, expected], `Unicode pattern ${pattern} should expand to ${expected}`);
	}
});

test('expandDirectories with negative patterns', async t => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'src', 'components'), {recursive: true});
	fs.mkdirSync(path.join(cwd, 'lib', 'components'), {recursive: true});

	// Test negative patterns with globstar directories
	const cases = [
		{
			patterns: ['**/components', '!lib/**/components'],
			expected: {
				positive: ['**/components', '**/components/**'],
				negative: ['lib/**/components/**'],
			},
		},
		{
			patterns: ['src/**/components', '!src/**/components'],
			expected: {
				positive: ['src/**/components', 'src/**/components/**'],
				negative: ['src/**/components/**'],
			},
		},
	];

	for (const {patterns, expected} of cases) {
		// eslint-disable-next-line no-await-in-loop
		const tasks = await runGenerateGlobTasks(t, patterns, {cwd});

		// Find positive and negative patterns in results
		const positivePatterns = tasks[0].patterns.filter(p => !p.startsWith('!'));
		const negativePatterns = tasks[0].options.ignore;

		assert.deepStrictEqual(positivePatterns, expected.positive.filter(p => !p.startsWith('!')), `Positive patterns should be expanded correctly for ${patterns.join(', ')}`);

		// Check that negative patterns are properly handled in ignore array
		const expectedIgnore = new Set(expected.negative.map(p => p.replace(/^!/u, '')));
		assert.ok(
			negativePatterns.some(p => expectedIgnore.has(p)),
			`Negative patterns should be in ignore array for ${patterns.join(', ')}`,
		);
	}
});

// A trailing separator says the same thing about a directory as its absence does, and the rest of the expansion accepts it, so the globstar form has to as well: `**/deep/` names a directory the same way `x/deep/` does.
test('expandDirectories accepts a trailing separator on a globstar directory', async t => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'x', 'deep'), {recursive: true});

	for (const [pattern, expected] of [
		['**/deep/', '**/deep/**/*'],
		['x/deep/', 'x/deep/**'],
		['x/**/deep/', 'x/**/deep/**/*'],
	]) {
		// eslint-disable-next-line no-await-in-loop
		const tasks = await runGenerateGlobTasks(t, [pattern], {cwd});
		assert.strictEqual(tasks.length, 1, `Pattern ${pattern}`);
		assert.deepStrictEqual(tasks[0].patterns, [pattern, expected], `Pattern ${pattern}`);
	}
});

// An empty list of file names beside extensions asks for those extensions, the same as leaving the list out does. Without that, a caller that computed the list and got nothing back asked for nothing at all.
test('expandDirectories reads an empty files list beside extensions', async t => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'img'), {recursive: true});

	for (const [expandDirectories, patterns] of [
		[{files: [], extensions: ['js']}, ['img/**/*.js']],
		[{extensions: ['js']}, ['img/**/*.js']],
		[{files: ['a']}, ['img/**/a']],
		[{files: [], extensions: []}, []],
		[[], []],
		[{}, ['img', 'img/**']],
	]) {
		// eslint-disable-next-line no-await-in-loop
		const tasks = await runGenerateGlobTasks(t, ['img'], {cwd, expandDirectories});
		assert.strictEqual(tasks.length, 1, `Options ${JSON.stringify(expandDirectories)}`);
		assert.deepStrictEqual(tasks[0].patterns, patterns, `Options ${JSON.stringify(expandDirectories)}`);
	}
});

// A name that starts with a dot is a whole name rather than an extension, so it is not given one.
test('expandDirectories accepts a file name that starts with a dot', async t => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'img'), {recursive: true});

	for (const [files, expected] of [
		[['.gitignore'], 'img/**/.gitignore'],
		[['.eslintrc.json'], 'img/**/.eslintrc.json'],
		[['plain'], 'img/**/plain.js'],
		[['plain.js'], 'img/**/plain.js'],
	]) {
		// eslint-disable-next-line no-await-in-loop
		const tasks = await runGenerateGlobTasks(t, ['img'], {cwd, expandDirectories: {files, extensions: ['js']}});
		assert.strictEqual(tasks.length, 1, `Files ${JSON.stringify(files)}`);
		assert.deepStrictEqual(tasks[0].patterns, [expected], `Files ${JSON.stringify(files)}`);
	}
});

// An extension is usually written with its dot, and a second one would make the pattern match a name ending in two dots.
test('expandDirectories accepts an extension written with its dot', async t => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'img'), {recursive: true});

	for (const [extensions, expected] of [
		[['.png'], 'img/**/*.png'],
		[['.png', 'jpg'], 'img/**/*.{png,jpg}'],
		[['png'], 'img/**/*.png'],
	]) {
		// eslint-disable-next-line no-await-in-loop
		const tasks = await runGenerateGlobTasks(t, ['img'], {cwd, expandDirectories: {extensions}});
		assert.strictEqual(tasks.length, 1, `Extensions ${JSON.stringify(extensions)}`);
		assert.deepStrictEqual(tasks[0].patterns, [expected], `Extensions ${JSON.stringify(extensions)}`);
	}
});

test('expandDirectories with multiple globstars', async t => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'a', 'b', 'c', 'target'), {recursive: true});

	// Patterns with multiple globstars - should expand the last directory pattern
	const multiGlobstarPatterns = [
		{pattern: '**/a/**/target', expected: '**/a/**/target/**'},
		{pattern: '**/**/target', expected: '**/**/target/**'},
		{pattern: '**/target/**/nested', expected: '**/target/**/nested/**'},
	];

	for (const {pattern, expected} of multiGlobstarPatterns) {
		// eslint-disable-next-line no-await-in-loop
		const tasks = await runGenerateGlobTasks(t, [pattern], {cwd});
		assert.deepStrictEqual(tasks[0].patterns, [pattern, expected], `Multi-globstar pattern ${pattern} should expand to ${expected}`);
	}

	// Should NOT expand if last part isn't a simple directory
	const invalidMultiPatterns = [
		'**/a/**/*.js', // Ends with wildcard extension
		'**/a/**/b/c', // Has path after last globstar
		'**/a/**', // Ends with globstar
	];

	for (const pattern of invalidMultiPatterns) {
		// eslint-disable-next-line no-await-in-loop
		const tasks = await runGenerateGlobTasks(t, [pattern], {cwd});
		assert.deepStrictEqual(tasks[0].patterns, [pattern], `Pattern ${pattern} should not be expanded`);
	}
});

for (const followSymbolicLinks of [true, false]) {
	test(`async directory exclusions use the custom fs with followSymbolicLinks: ${followSymbolicLinks}`, async () => {
		const method = followSymbolicLinks ? 'stat' : 'lstat';
		const calls = [];
		const customFs = {
			promises: {
				async [method](filePath) {
					calls.push(filePath);
					return {isDirectory: () => path.basename(filePath) === 'virtual-directory'};
				},
			},
		};
		const [task] = await generateGlobTasks('**/*', {
			followSymbolicLinks,
			ignore: ['virtual-directory'],
			fs: customFs,
		});

		assert.deepStrictEqual(task.patterns, ['**/*']);
		assert.deepStrictEqual(task.options.ignore, ['virtual-directory', 'virtual-directory/**']);
		assert.ok(calls.includes(path.resolve('virtual-directory')));
	});
}

test('async directory exclusions also support callback filesystem methods', async () => {
	const [task] = await generateGlobTasks('**/*', {
		ignore: ['virtual-directory'],
		fs: {
			stat(filePath, callback) {
				callback(null, {isDirectory: () => true});
			},
		},
	});

	assert.deepStrictEqual(task.options.ignore, ['virtual-directory', 'virtual-directory/**']);
});
