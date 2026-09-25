import {execFileSync} from 'node:child_process';
import process from 'node:process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {temporaryDirectory} from 'tempy';
import {isIgnoredByIgnoreFilesSync} from '../index.js';
import {runGlobby} from './_utilities.js';

// The search skips the directories it can prove are ignored. These are the cases where a skip built from a rule reached further than the rule, so a file came back missing that the filter alone would have kept.

const isolatedHome = temporaryDirectory();
const gitEnvironment = {
	...process.env,
	HOME: isolatedHome,
	XDG_CONFIG_HOME: isolatedHome,
	GIT_CONFIG_GLOBAL: '/dev/null',
	GIT_CONFIG_SYSTEM: '/dev/null',
};

// The tree is a repository before globby sees it, so the ignore files are read from the repository root, the way they are in use.
const createTree = files => {
	const cwd = temporaryDirectory();
	execFileSync('git', ['init', '-q'], {cwd, env: gitEnvironment});
	for (const [file, content] of Object.entries(files)) {
		const fullPath = path.join(cwd, file);
		fs.mkdirSync(path.dirname(fullPath), {recursive: true});
		fs.writeFileSync(fullPath, content);
	}

	return cwd;
};

const gitFiles = cwd => execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {cwd, encoding: 'utf8', env: gitEnvironment})
	.split('\0')
	.filter(file => file && !file.endsWith('.gitignore'))
	.sort();

const globbyFiles = async (cwd, options) => {
	const files = await runGlobby('**', {
		cwd, gitignore: true, dot: true, ...options,
	});
	return files.filter(file => !file.startsWith('.git/') && !file.endsWith('.gitignore')).sort();
};

// A rule anchored to a nested ignore file is skipped by the path of that file's directory, and a directory name holding glob syntax has to be spelled out, or the skip reaches the siblings it matches as a glob.
for (const directory of ['[b]', '(a)', '{a,b}', '+(a)', '*a']) {
	test(`an anchored glob rule in the directory ${directory} skips nothing beside it`, async () => {
		const cwd = createTree({
			[`${directory}/.gitignore`]: '/x*/\n',
			[`${directory}/x1/keep.js`]: '',
			'a/x1/k.js': '',
			'aa/x1/k.js': '',
			'b/x1/k.js': '',
			'ba/x1/k.js': '',
		});

		assert.deepStrictEqual(await globbyFiles(cwd), gitFiles(cwd));
	});
}

// A backslash is an ordinary character of a name on POSIX, and an escape in a pattern, so a skip built from a directory holding one also reached the directory named without it.
for (const rule of ['build/', '/build', 'x*/']) {
	test(`a rule ${rule} in a directory whose name holds a backslash skips nothing beside it`, {skip: process.platform === 'win32'}, async () => {
		const cwd = createTree({
			'a\\(b/.gitignore': `${rule}\n`,
			'a\\(b/build/k.js': '',
			'a\\(b/x1/k.js': '',
			'a(b/build/k.js': '',
			'a(b/x1/k.js': '',
		});

		assert.deepStrictEqual(await globbyFiles(cwd), gitFiles(cwd));
	});
}

// Fast-glob applies `baseNameMatch` to the patterns it skips with, so a skip of no separator that is anchored to the cwd reached every depth.
test('a rule anchored to the cwd skips nothing deeper with baseNameMatch', async () => {
	const cwd = createTree({
		'.gitignore': '/build\n/x*\n',
		'build/k.js': '',
		'a/build/k.js': '',
		'xf.js': '',
		'a/xf.js': '',
		'keep.js': '',
	});

	assert.deepStrictEqual(await globbyFiles(cwd, {baseNameMatch: true}), gitFiles(cwd));
});

// The ignore files are searched for with the rules found so far, and a `.gitignore` rule naming another ignore file skipped it, so its rules never applied.
test('an ignore file that a gitignore rule names is still read', async () => {
	const cwd = createTree({
		'.gitignore': '.npmignore\n',
		'.npmignore': 'secret.js\n',
		'sub/.npmignore': 'secret2.js\n',
		'secret.js': '',
		'sub/secret2.js': '',
		'keep.js': '',
	});

	assert.deepStrictEqual(await runGlobby('**', {cwd, gitignore: true, ignoreFiles: '**/.npmignore'}), ['keep.js']);
});

// An ignore file the caller names above the cwd applies from its own directory, the way a `.prettierignore` at the root of a monorepo is meant for every package in it, inside a repository or not.
test('an ignore file above the cwd applies from its own directory', async () => {
	const root = temporaryDirectory();
	for (const [file, content] of Object.entries({
		'.myignore': '*.txt\n', 'sub/a.txt': '', 'sub/b.txt': '', 'sub/keep.js': '',
	})) {
		fs.mkdirSync(path.dirname(path.join(root, file)), {recursive: true});
		fs.writeFileSync(path.join(root, file), content);
	}

	const cwd = path.join(root, 'sub');
	const isIgnored = isIgnoredByIgnoreFilesSync('../.myignore', {cwd});
	assert.deepStrictEqual(['a.txt', 'b.txt', 'keep.js'].filter(file => isIgnored(path.join(cwd, file))), ['a.txt', 'b.txt']);
	assert.deepStrictEqual(await runGlobby('**', {cwd, ignoreFiles: '../.myignore'}), ['keep.js']);
	assert.deepStrictEqual(await runGlobby('**', {cwd, ignoreFiles: path.join(root, '.myignore')}), ['keep.js']);

	// The same file named through a symbolic link to its directory.
	const link = path.join(temporaryDirectory(), 'link');
	fs.symlinkSync(root, link, 'dir');
	assert.deepStrictEqual(await runGlobby('**', {cwd, ignoreFiles: path.join(link, '.myignore')}), ['keep.js']);

	// A rule anchored to the directory of its file names what is there, not what is in the cwd.
	fs.writeFileSync(path.join(root, '.myignore'), '/keep.js\n/sub/a.txt\n');
	assert.deepStrictEqual(await runGlobby('**', {cwd, ignoreFiles: '../.myignore'}), ['b.txt', 'keep.js']);
});

// The closer ignore file has the last word, also over one the caller names above the cwd, which the search finds after it.
test('an ignore file in the cwd wins over one named above it', async () => {
	const root = temporaryDirectory();
	for (const [file, content] of Object.entries({
		'.gitignore': '*.log\n', 'sub/.gitignore': '!keep.log\n', 'sub/keep.log': '', 'sub/other.log': '', 'sub/a.js': '',
	})) {
		fs.mkdirSync(path.dirname(path.join(root, file)), {recursive: true});
		fs.writeFileSync(path.join(root, file), content);
	}

	const cwd = path.join(root, 'sub');
	const found = await runGlobby('*', {cwd, gitignore: true, ignoreFiles: '../.gitignore'});
	assert.deepStrictEqual(found.sort(), ['a.js', 'keep.log']);
	assert.ok(!isIgnoredByIgnoreFilesSync(['../.gitignore', '**/.gitignore'], {cwd})('keep.log'));
});

// A negation is compared with the rules by name to decide what may be skipped, and only a plain name can be compared that way: the `ignore` package reads a bracket expression, an escape and whitespace differently from Git, and a separator inside a set is no separator between names. Any other negation counts as one that could re-include anything.
for (const [rules, files] of [
	['dd\n!d[[:alpha:]]\n', ['dd/x', 'keep']],
	['dd/\n!d[]d]/\n', ['dd/x', 'keep']],
	['dd\n!/d[\\^d]\n', ['dd/x', 'keep']],
	['xab\n!x[[:alpha:]]b\n', ['xab', 'deep/xab', 'xb']],
	['x*\n!x[a/]b\n', ['xab', 'xb']],
	// The `ignore` package trims the whitespace at the end of a name, which Git keeps, and reads an escape before it as no escape.
	['dd\\ \n!dd\\ \n', ['dd /x', 'keep']],
	['dd\t\n!d?\t\n', ['dd\t/x', 'keep']],
	['foo\\ \n!foo /\n', ['foo /f0', 'keep']],
	['a b /\n!a b /\n', ['a b /f0', 'keep']],
]) {
	test(`a negation that is no plain name keeps what it re-includes: ${JSON.stringify(rules)}`, async () => {
		const cwd = createTree(Object.fromEntries([['.gitignore', rules], ...files.map(file => [file, ''])]));
		assert.deepStrictEqual(await globbyFiles(cwd), gitFiles(cwd));
	});
}

// The search for ignore files skips with the same comparison, so the ignore file inside a directory such a negation re-includes was never read.
test('an ignore file in a directory a negation with a bracket expression re-includes is read', async () => {
	const cwd = createTree({
		'.gitignore': 'dd\n!d[[:alpha:]]\n',
		'dd/.gitignore': 'x\n',
		'dd/x': '',
		'dd/y': '',
	});

	assert.deepStrictEqual(await globbyFiles(cwd), gitFiles(cwd));
});

// Past a limit, the prune patterns cost more than they save and the rest are left to the filter, which still answers for every rule.
test('an ignore file in each of many directories still matches git', async () => {
	const files = {'.gitignore': 'node_modules\n'};
	for (let index = 0; index < 150; index++) {
		files[`packages/p${index}/.gitignore`] = `dist/\n*.log\nonly-${index}/\n`;
		files[`packages/p${index}/dist/out.js`] = '';
		files[`packages/p${index}/only-${index}/x.js`] = '';
		files[`packages/p${index}/a.log`] = '';
		files[`packages/p${index}/keep.js`] = '';
	}

	const cwd = createTree(files);
	assert.deepStrictEqual(await globbyFiles(cwd), gitFiles(cwd));
});
