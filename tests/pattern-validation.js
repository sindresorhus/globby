import {Buffer} from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import {format} from 'node:util';
import assert from 'node:assert/strict';
import test from 'node:test';
import {temporaryDirectory} from 'tempy';
import {isIgnoredByIgnoreFiles, isIgnoredByIgnoreFilesSync, isGitIgnoredSync} from '../ignore.js';
import {
	globby,
	globbySync,
	globbyStream,
	isDynamicPattern,
	generateGlobTasks,
	generateGlobTasksSync,
} from '../index.js';
import {invalidPatterns, runGlobby} from './_utilities.js';

const patternsMessage = 'Patterns must be a non-empty string or an array of non-empty strings';
const ignoreMessage = 'The `ignore` option must be a string or an array of strings';

// Rejected for being an invalid pattern
for (const value of invalidPatterns) {
	const valueString = format(value);

	test(`throws for invalid patterns input: ${valueString}`, async () => {
		await assert.rejects(globby(value), {name: 'TypeError', message: patternsMessage});
		assert.throws(() => globbySync(value), {name: 'TypeError', message: patternsMessage});
		assert.throws(() => globbyStream(value), {name: 'TypeError', message: patternsMessage});
		assert.throws(() => isDynamicPattern(value), {name: 'TypeError', message: patternsMessage});
		await assert.rejects(generateGlobTasks(value), {name: 'TypeError', message: patternsMessage});
		assert.throws(() => generateGlobTasksSync(value), {name: 'TypeError', message: patternsMessage});
	});
}

// The `ignore` option is read as glob patterns like any other, so a value that is not one is rejected the same way. Left unchecked it reached further into the search and reported whatever the first thing it touched said. A falsy value asks for no ignore at all, which is an empty list of patterns, and so does a list of empty entries.
for (const value of invalidPatterns) {
	if (!value || (Array.isArray(value) && value[0] === '')) {
		continue;
	}

	const valueString = format(value);

	test(`throws for an invalid ignore input: ${valueString}`, async () => {
		await assert.rejects(globby('*', {ignore: value}), {name: 'TypeError', message: ignoreMessage});
		assert.throws(() => globbySync('*', {ignore: value}), {name: 'TypeError', message: ignoreMessage});
		assert.throws(() => globbyStream('*', {ignore: value}), {name: 'TypeError', message: ignoreMessage});
	});
}

// An empty pattern is not a name of nothing, it is the name of the directory the search starts from: joined onto the cwd it is the cwd, which is a directory, so it expanded to `**` and every file below the cwd came back.
test('an empty pattern is rejected, and an empty ignore entry is dropped', async () => {
	const temporary = temporaryDirectory();
	fs.mkdirSync(path.join(temporary, 'sub'), {recursive: true});
	fs.writeFileSync(path.join(temporary, 'top.txt'), '');
	fs.writeFileSync(path.join(temporary, 'sub', 'nested.txt'), '');

	await assert.rejects(globby('', {cwd: temporary}), {name: 'TypeError', message: patternsMessage});
	await assert.rejects(globby([''], {cwd: temporary}), {name: 'TypeError', message: patternsMessage});
	assert.throws(() => globbySync('', {cwd: temporary}), {name: 'TypeError', message: patternsMessage});
	assert.throws(() => globbySync(['', '*.txt'], {cwd: temporary}), {name: 'TypeError', message: patternsMessage});
	assert.throws(() => globbyStream('', {cwd: temporary}), {name: 'TypeError', message: patternsMessage});
	assert.throws(() => isDynamicPattern(''), {name: 'TypeError', message: patternsMessage});
	assert.throws(() => isDynamicPattern(['']), {name: 'TypeError', message: patternsMessage});
	assert.throws(() => generateGlobTasksSync('', {cwd: temporary}), {name: 'TypeError', message: patternsMessage});
	assert.throws(() => generateGlobTasksSync([''], {cwd: temporary}), {name: 'TypeError', message: patternsMessage});
	await assert.rejects(generateGlobTasks('', {cwd: temporary}), {name: 'TypeError', message: patternsMessage});
	await assert.rejects(generateGlobTasks([''], {cwd: temporary}), {name: 'TypeError', message: patternsMessage});

	// An empty entry in an `ignore` list names nothing, which is what a list read from a file line by line ends in, so it is dropped.
	assert.deepStrictEqual(await globby('**/*.txt', {cwd: temporary, ignore: ['']}), ['top.txt', 'sub/nested.txt']);
	assert.deepStrictEqual(globbySync('**/*.txt', {cwd: temporary, ignore: ['sub', '']}), ['top.txt']);
	const streamed = await globbyStream('**/*.txt', {cwd: temporary, ignore: ['']}).toArray();
	assert.deepStrictEqual(streamed.sort(), ['sub/nested.txt', 'top.txt']);
	assert.strictEqual(isGitIgnoredSync({cwd: temporary, ignore: ['']})('top.txt'), false);

	// `ignoreFiles` rejects it, the same as the patterns do, and the message names the option rather than the patterns argument.
	const ignoreFilesMessage = 'The `ignoreFiles` option must be a non-empty string or an array of non-empty strings';
	await assert.rejects(globby('*.txt', {cwd: temporary, ignoreFiles: ['']}), {name: 'TypeError', message: ignoreFilesMessage});
	assert.throws(() => globbySync('*.txt', {cwd: temporary, ignoreFiles: ['', 'x']}), {name: 'TypeError', message: ignoreFilesMessage});
	assert.throws(() => globbySync('*.txt', {cwd: temporary, ignoreFiles: 5}), {name: 'TypeError', message: ignoreFilesMessage});

	// A falsy value on its own still asks for no ignore at all, as any other falsy value does.
	assert.deepStrictEqual(globbySync('*.txt', {cwd: temporary, ignore: ''}), ['top.txt']);
	assert.deepStrictEqual(globbySync('*.txt', {cwd: temporary, ignoreFiles: ''}), ['top.txt']);
});

// The value is a flag, a list of file names, or an object carrying those two lists. A string is none of those, and spreading one into the options turned it into indexed characters, which name neither a file nor an extension, so the directory expanded to everything below it. An empty name is no name at all: one in a list of extensions spelled the pattern `dir/**/.`, which matches nothing.
test('the `expandDirectories` option is rejected for a value that names no file', async () => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'tmp'), {recursive: true});
	for (const name of ['a', 'b', 'c', 'd', 'e']) {
		fs.writeFileSync(path.join(cwd, 'tmp', `${name}.tmp`), '');
	}

	const message = 'The `expandDirectories` option must be a boolean, an array of file names, or an object with `files` and `extensions`';
	await assert.rejects(globby('tmp', {cwd, expandDirectories: 'cat'}), {name: 'TypeError', message});
	assert.throws(() => globbySync('tmp', {cwd, expandDirectories: 'cat'}), {name: 'TypeError', message});
	assert.throws(() => generateGlobTasksSync('tmp', {cwd, expandDirectories: 5}), {name: 'TypeError', message});
	// A falsy value other than `false` is not a value the option takes either. It used to be read as `false`, which turned the expansion off and quietly changed the search.
	for (const expandDirectories of [0, '', NaN]) {
		assert.throws(() => globbySync('tmp', {cwd, expandDirectories}), {name: 'TypeError', message}, `expandDirectories: ${String(expandDirectories)}`);
	}

	assert.throws(() => globbySync('tmp', {cwd, expandDirectories: {files: 'cat'}}), {
		name: 'TypeError',
		message: 'The `expandDirectories.files` option must be an array of strings',
	});
	assert.throws(() => globbySync('tmp', {cwd, expandDirectories: {files: [5]}}), {
		name: 'TypeError',
		message: 'The `expandDirectories.files` option must be a non-empty string or an array of non-empty strings',
	});
	assert.throws(() => globbySync('tmp', {cwd, expandDirectories: {extensions: ['']}}), {
		name: 'TypeError',
		message: 'The `expandDirectories.extensions` option must be a non-empty string or an array of non-empty strings',
	});

	// The values that are read as they are still read as they are.
	assert.deepStrictEqual(await runGlobby('tmp', {cwd, expandDirectories: ['a*', 'b*']}), ['tmp/a.tmp', 'tmp/b.tmp']);
	assert.deepStrictEqual(await runGlobby('tmp', {cwd, expandDirectories: {extensions: ['tmp']}}), ['tmp/a.tmp', 'tmp/b.tmp', 'tmp/c.tmp', 'tmp/d.tmp', 'tmp/e.tmp']);
	assert.deepStrictEqual(await runGlobby('tmp', {cwd, expandDirectories: false, onlyFiles: false}), ['tmp']);
});

// An absent options object and a `null` one ask for the same search, and reading a property off the second named nothing more than which property was read. A null options object carries no cwd, so it searches the directory the process is in, exactly as an absent one does. Reading a property off it used to throw instead.
test('a null options object asks for the same search as no options at all', async () => {
	const withNull = await globby('*.js', null);
	const withoutOptions = await globby('*.js');
	assert.deepStrictEqual(withNull.sort(), withoutOptions.sort());
	assert.ok(withoutOptions.length > 0, 'the project has files of its own to find');

	assert.deepStrictEqual(globbySync('*.js', null).sort(), globbySync('*.js').sort());
	assert.deepStrictEqual(await globbyStream('*.js', null).toArray(), await globbyStream('*.js').toArray());
});

// The predicate functions search for the ignore files with the patterns they are given, so an empty one used to reach that search and come back as whatever the search said. Every entry point that takes a list of patterns rejects it the same way.
test('an empty pattern is rejected by the predicate functions too', async () => {
	const message = 'Patterns must be a non-empty string or an array of non-empty strings';
	await assert.rejects(isIgnoredByIgnoreFiles(''), {name: 'TypeError', message});
	assert.throws(() => isIgnoredByIgnoreFilesSync(''), {name: 'TypeError', message});
	await assert.rejects(isIgnoredByIgnoreFiles(['', '**/.gitignore']), {name: 'TypeError', message});
	assert.throws(() => isIgnoredByIgnoreFilesSync(['', '**/.gitignore']), {name: 'TypeError', message});
});

// Nothing globby is given is written to: the options object, the pattern list, the `ignore` list and the `expandDirectories` object are all the caller's, and a second call with the same ones has to answer the same. A module is strict, so a frozen object turns a single write into a throw.
test('nothing it is given is written to', async () => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'src'), {recursive: true});
	fs.writeFileSync(path.join(cwd, 'src', 'a.js'), '');
	fs.writeFileSync(path.join(cwd, 'src', 'b.js'), '');
	fs.writeFileSync(path.join(cwd, 'src', '.gitignore'), 'b.js\n');

	const freezeDeep = value => {
		if (value && typeof value === 'object' && !Object.isFrozen(value)) {
			for (const item of Object.values(value)) {
				freezeDeep(item);
			}

			Object.freeze(value);
		}

		return value;
	};

	const ignored = freezeDeep({
		cwd,
		dot: true,
		gitignore: true,
		ignore: ['**/*.js', '!src/a.js'],
	});
	const expanded = freezeDeep({cwd, expandDirectories: {files: ['a'], extensions: ['js']}});
	const patterns = freezeDeep(['**/*']);

	// The rule in the ignore file takes `b.js` out, and the `ignore` list takes both `.js` files out and puts `a.js` back, so what is left is the ignore file itself, which `dot` asks for.
	const ignoredResult = ['src/.gitignore'];
	assert.deepStrictEqual(await globby(patterns, ignored), ignoredResult);
	assert.deepStrictEqual(globbySync(patterns, ignored), ignoredResult);
	assert.deepStrictEqual(await globbyStream(patterns, ignored).toArray(), ignoredResult);
	assert.deepStrictEqual(await globby(patterns, ignored), ignoredResult, 'a second call with the same arguments answers the same');

	assert.deepStrictEqual(await globby(freezeDeep(['src']), expanded), ['src/a.js']);
	assert.deepStrictEqual(globbySync(freezeDeep(['src']), expanded), ['src/a.js']);
});

// The `cwd` is a path or a `file:` URL. A value that is neither used to be reported by whichever path call saw it first, naming an internal argument, and a falsy one crashed where an empty path did not.
test('a cwd that is neither a path nor a URL is rejected, and a falsy one is no cwd', async () => {
	const cwd = temporaryDirectory();
	fs.writeFileSync(path.join(cwd, 'a.js'), '');

	const message = 'The `cwd` option must be a path or a `file:` URL';
	await assert.rejects(globby('*', {cwd: 5}), {name: 'TypeError', message});
	assert.throws(() => globbySync('*', {cwd: {}}), {name: 'TypeError', message});
	assert.throws(() => globbyStream('*', {cwd: Symbol('cwd')}), {name: 'TypeError', message});
	assert.throws(() => isIgnoredByIgnoreFilesSync('**/.gitignore', {cwd: Buffer.from(cwd)}), {name: 'TypeError', message});
	assert.throws(() => isGitIgnoredSync({cwd: true}), {name: 'TypeError', message});

	// A URL of another scheme is a URL, but not a path, and the error names the option rather than the scheme check inside Node.
	for (const url of [new URL('https://example.com/x'), new URL('ftp://example.com/x')]) {
		assert.throws(() => globbySync('*', {cwd: url}), {name: 'TypeError', message}, url.href);
	}

	const withoutCwd = globbySync('*.nonexistent');
	const falsyCwds = [undefined, null, '', false, 0].map(value => globbySync('*.nonexistent', {cwd: value}));
	assert.deepStrictEqual(falsyCwds, [withoutCwd, withoutCwd, withoutCwd, withoutCwd, withoutCwd]);

	assert.deepStrictEqual(globbySync('*', {cwd: new URL(`file://${cwd}`)}), ['a.js']);
});

// The predicates take the `ignore` option too, and it is a list of patterns there as well, but it keeps paths out of the search for the ignore files rather than out of the results. A value that is not one was left for the search to report, which said nothing about which option it came from.
test('the predicates name an ignore value that is not a list of patterns', async () => {
	const cwd = temporaryDirectory();
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'a.log\n');
	fs.writeFileSync(path.join(cwd, 'a.log'), '');
	fs.writeFileSync(path.join(cwd, 'b.js'), '');

	const message = 'The `ignore` option must be a string or an array of strings';
	const invalid = [5, {}, [5], true];
	const fromSync = invalid.map(value => {
		try {
			isGitIgnoredSync({cwd, ignore: value});
			return 'no error';
		} catch (error) {
			return error.message;
		}
	});

	const fromAsync = [];
	for (const value of invalid) {
		try {
			// eslint-disable-next-line no-await-in-loop
			await isIgnoredByIgnoreFiles('**/.gitignore', {cwd, ignore: value});
			fromAsync.push('no error');
		} catch (error) {
			fromAsync.push(error.message);
		}
	}

	assert.deepStrictEqual(fromSync, [message, message, message, message]);
	assert.deepStrictEqual(fromAsync, [message, message, message, message]);

	// A falsy value asks for no exclusion, and a value that answers for the rest still works.
	assert.ok(isGitIgnoredSync({cwd, ignore: false})(path.join(cwd, 'a.log')));
	assert.ok((await isIgnoredByIgnoreFiles('**/.gitignore', {cwd, ignore: 'src'}))(path.join(cwd, 'a.log')));
});

// The filters the predicates return take a path, or a `file:` URL for it. A value that is neither used to be reported by a method the matcher called on it, which said nothing about the value at all.
test('a filter is told what path it was given', () => {
	const cwd = temporaryDirectory();
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'a.log\n');
	fs.writeFileSync(path.join(cwd, 'a.log'), '');

	const message = 'The path to filter must be a path or a `file:` URL';
	const isIgnored = isGitIgnoredSync({cwd});
	const isIgnoredByFiles = isIgnoredByIgnoreFilesSync('**/.gitignore', {cwd});

	// A URL of another scheme is not a path either, and the error names the value rather than the scheme check inside Node.
	const invalid = [5, null, undefined, {}, Buffer.from('a.log'), ['a.log'], new URL('https://example.com/x')];
	const thrown = invalid.map(value => {
		try {
			isIgnored(value);
			return 'no error';
		} catch (error) {
			return error.message;
		}
	});

	assert.deepStrictEqual(thrown, invalid.map(() => message));
	assert.throws(() => isIgnoredByFiles(5), {name: 'TypeError', message});

	// A relative path, an absolute one, a `file:` URL and the name of a rule are all paths.
	assert.ok(isIgnored('a.log'));
	assert.ok(isIgnored(path.join(cwd, 'a.log')));
	const fileUrl = new URL(`file://${path.join(cwd, 'a.log')}`);
	assert.ok(isIgnored(fileUrl));
	assert.ok(!isIgnored('b.js'));
});

// A sign with nothing after it names no pattern, the same as a line in an ignore file that is nothing but a sign. It was read as the empty name, which the directory expansion took for the directory to expand, and an exclusion of `**` is every path, so the whole result went with it.
test('a negation with nothing after it names nothing', async () => {
	const cwd = temporaryDirectory();
	fs.writeFileSync(path.join(cwd, 'a.js'), '');
	fs.writeFileSync(path.join(cwd, 'b.txt'), '');

	// A body naming the cwd is a directory exclusion, whether it is spelled directly or with a segment that cancels a parent step. A file outside the cwd is still a different path from the file of the same name inside it.
	const everything = ['a.js', 'b.txt'];
	const afterTheSign = await runGlobby(['**/*', '!'], {cwd});
	const onItsOwn = await runGlobby('!', {cwd});
	const besideANegation = await runGlobby(['**/*', '!', '!a.js'], {cwd});
	const beforeAPattern = await runGlobby(['!', 'a.js'], {cwd});
	const forTheCwd = await runGlobby(['**/*', '!.'], {cwd});
	const forTheCwdWithASlash = await runGlobby(['**/*', '!./'], {cwd});
	const forAPath = await runGlobby(['**/*', '!./a.js'], {cwd});
	const forAStepOut = await runGlobby(['**/*', '!../a.js'], {cwd});
	const forACancelledStep = await runGlobby(['**/*', '!a/..'], {cwd});

	assert.deepStrictEqual(afterTheSign.sort(), everything);
	assert.deepStrictEqual(onItsOwn.sort(), everything);
	assert.deepStrictEqual(besideANegation.sort(), ['b.txt']);
	assert.deepStrictEqual(beforeAPattern.sort(), ['a.js']);
	assert.deepStrictEqual(forTheCwd, []);
	assert.deepStrictEqual(forTheCwdWithASlash, []);
	assert.deepStrictEqual(forAPath.sort(), ['b.txt']);
	assert.deepStrictEqual(forAStepOut.sort(), everything);
	assert.deepStrictEqual(forACancelledStep, []);
});
