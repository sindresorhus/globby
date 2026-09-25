import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import assert from 'node:assert/strict';
import test from 'node:test';
import {temporaryDirectory} from 'tempy';
import {globbySync, isGitIgnoredSync} from '../index.js';

// The oracle is git in the same repository, with the system and global configuration neutralized so that only the rules written here decide anything.
const isolatedHome = temporaryDirectory();
const gitEnvironment = {
	...process.env,
	HOME: isolatedHome,
	XDG_CONFIG_HOME: isolatedHome,
	GIT_CONFIG_GLOBAL: '/dev/null',
	GIT_CONFIG_SYSTEM: '/dev/null',
};

const git = (arguments_, cwd, input) => {
	try {
		return execFileSync('git', arguments_, {
			cwd, encoding: 'utf8', env: gitEnvironment, input,
		}).split('\0').filter(Boolean);
	} catch (error) {
		return String(error.stdout ?? '').split('\0').filter(Boolean);
	}
};

const SEPARATOR_TREE = ['app.js', 'a/keep.js', 'a/x/keep.js', 'ab/keep.js', 'b/keep.js', 'b/a/keep.js', 'x/a/keep.js', 'a b/keep.js'];

// Every path a bracket expression holding a separator could name if the matcher read the separator as one the expression matches, asked of git the way the filter asks: a name, and a directory by its name and by its name with a separator.
const SEPARATOR_NAMES = ['a', 'a/', 'b', 'b/', 'x', 'x/', 'a/b', 'a/b/', 'a/x', 'a/x/', 'ab', 'ab/', 'app.js', 'a b', 'a b/'];

const createRepository = gitignore => {
	const cwd = temporaryDirectory();
	git(['init', '-q'], cwd);

	for (const file of SEPARATOR_TREE) {
		const fullPath = path.join(cwd, file);
		fs.mkdirSync(path.dirname(fullPath), {recursive: true});
		fs.writeFileSync(fullPath, '');
	}

	fs.writeFileSync(path.join(cwd, '.gitignore'), `${gitignore}\n`);
	return cwd;
};

const relevant = files => files
	.map(String)
	.filter(file => !file.startsWith('.git/') && !file.endsWith('.gitignore'))
	.sort();

// A separator cannot be a character of a name, so one inside a bracket expression is not one the expression names: `[a/]b` names `ab`, and an expression with nothing else in it names nothing. The matcher read the separator as one the expression matches, which turned the rule into one naming a path, and the directory the rule never named went with it.
test('a bracket expression names the characters beside a separator, not the separator', () => {
	for (const [rule, expected] of [
		['[a/]b', ['ab', 'ab/']],
		['a[b/]', ['ab', 'ab/']],
		['a[/b]', ['ab', 'ab/']],
		['[a/]', ['a', 'a/', 'a/b', 'a/b/', 'a/x', 'a/x/']],
		['a[/]b', []],
		['a[/]', []],
		['a[/x]b', []],
		['a[x/]b', []],
		['a[/x/]b', []],
		['a[/b/c', []],
		['a[b/c]d', []],
		['[a/b]c', []],
		['a[bc/d]e', []],
		['a[/b]c', []],
		['a[/bc]d', []],
	]) {
		const cwd = createRepository(rule);
		const ignoredByGit = git(['check-ignore', '--no-index', '-z', '--stdin'], cwd, SEPARATOR_NAMES.join('\0'));

		assert.deepStrictEqual(ignoredByGit.sort(), expected.sort(), `git reads ${rule} as naming ${JSON.stringify(expected)}`);

		const isIgnored = isGitIgnoredSync({cwd});
		for (const name of SEPARATOR_NAMES) {
			assert.strictEqual(
				isIgnored(path.join(cwd, name)),
				ignoredByGit.includes(name),
				`${rule} decides about ${JSON.stringify(name)}`,
			);
		}
	}
});

// The list the search returns is the other half of the answer: a rule that names nothing must not take a directory with it.
test('a bracket expression holding a separator takes no directory with it', () => {
	for (const rule of ['a[/]b', 'a[/]', 'a[/x]b', 'a[x/]b', 'a[/b]', 'a[/b/c', 'a[b/c]d', '[a/b]c']) {
		const cwd = createRepository(rule);
		const expected = relevant(git(['ls-files', '--others', '--exclude-standard', '-z'], cwd));
		assert.deepStrictEqual(relevant(globbySync('**/*', {cwd, gitignore: true, dot: true})), expected, rule);
	}
});

// A `[` inside a bracket expression is a character of the expression, and does not open another one, so the `]` after it closes the expression. The check that drops a rule whose expression is never closed read it as opening one instead, so `[![]` was dropped as unclosed and named nothing, where git reads it as a set of everything but `[` and named every one of them.
test('a bracket inside a bracket expression is a character of the expression', () => {
	const NAMES = ['q', 'c', '[', 'p/q', 'a/b', 'a/a', 'a/[', 'a1b/x', 'b/a', 'keep.js'];
	const TREE = [...NAMES, 'sub/keep.js'];

	for (const rule of [
		'[![]',
		'[![]a',
		'[![]*',
		'[[]',
		'[[]a',
		'[[][]',
		'[[',
		'[a[]',
		'[a[]b',
		'[![][!]',
		'[[[]a]',
	]) {
		const cwd = temporaryDirectory();
		git(['init', '-q'], cwd);
		for (const file of TREE) {
			const fullPath = path.join(cwd, file);
			fs.mkdirSync(path.dirname(fullPath), {recursive: true});
			fs.writeFileSync(fullPath, '');
		}

		fs.writeFileSync(path.join(cwd, '.gitignore'), `${rule}\n`);
		const ignoredByGit = git(['check-ignore', '--no-index', '-z', '--stdin'], cwd, NAMES.join('\0'));
		const isIgnored = isGitIgnoredSync({cwd});

		for (const name of NAMES) {
			assert.strictEqual(isIgnored(path.join(cwd, name)), ignoredByGit.includes(name), `${rule} decides about ${JSON.stringify(name)}`);
		}

		const expected = relevant(git(['ls-files', '--others', '--exclude-standard', '-z'], cwd));
		assert.deepStrictEqual(relevant(globbySync('**/*', {cwd, gitignore: true, dot: true})), expected, rule);
	}
});

// A `*` or a `?` inside a bracket expression is a character of the set, not a wildcard. The matcher read both as wildcards there, so `[?a]` named every character that is neither `?` nor `a`, and a rule naming two characters of a name excluded a whole directory of files instead.
test('a wildcard inside a bracket expression is a character of the set', () => {
	const NAMES = ['?', '*', 'a', 'b', 'a?', 'a*', '?a', '*a', 'aa', 'keep.js', 'sub/?', 'sub/*'];
	const TREE = [...new Set(NAMES), 'sub/keep.js'];

	for (const rule of [
		'[?a]',
		'[*a]',
		'[a?]',
		'[a*]',
		'[?*]',
		'[a?b]',
		'[a*b]',
		'[?]x',
		'[*]x',
		'x[?]',
		'x[*]',
		'[?a]*',
		'[?a]?',
		'[[:alpha:]?]',
		'[?[:alpha:]]',
		'[!?a]',
	]) {
		const cwd = temporaryDirectory();
		git(['init', '-q'], cwd);
		for (const file of TREE) {
			const fullPath = path.join(cwd, file);
			fs.mkdirSync(path.dirname(fullPath), {recursive: true});
			fs.writeFileSync(fullPath, '');
		}

		fs.writeFileSync(path.join(cwd, '.gitignore'), `${rule}\n`);
		const ignoredByGit = git(['check-ignore', '--no-index', '-z', '--stdin'], cwd, NAMES.join('\0'));
		const isIgnored = isGitIgnoredSync({cwd});

		for (const name of NAMES) {
			assert.strictEqual(isIgnored(path.join(cwd, name)), ignoredByGit.includes(name), `${rule} decides about ${JSON.stringify(name)}`);
		}

		const expected = relevant(git(['ls-files', '--others', '--exclude-standard', '-z'], cwd));
		assert.deepStrictEqual(relevant(globbySync('**/*', {cwd, gitignore: true, dot: true})), expected, rule);
	}
});

// A `]` as the first character of a bracket expression is a character of the set, so `[]]` names `]` and `[][:alpha:]]` names `]` or a letter. The matcher read `[]` as an expression naming nothing at all, which is what a regular expression makes of it, so the rule named nothing and every file came back.
test('a bracket as the first character of an expression is a character of the set', () => {
	const NAMES = [']', ']a', 'a]', 'a]a', 'aa', 'a', ']1', '1]', 'a1]', ']-', '-]', ']a1', 'a]1', 'ax', 'a]x', 'sub/a]'];
	const TREE = [...NAMES, 'sub/keep.js'];

	for (const rule of [
		'[]]',
		'[]]]',
		'[]a]',
		'[]-]',
		'[]1]',
		'[]abc',
		'[]',
		'a[]]',
		'a[]]b',
		'[][:alpha:]]',
		'pre[][:alpha:]]post',
		'[]]/a',
		'[!]]',
		'x[]a]',
	]) {
		const cwd = temporaryDirectory();
		git(['init', '-q'], cwd);
		for (const file of TREE) {
			const fullPath = path.join(cwd, file);
			fs.mkdirSync(path.dirname(fullPath), {recursive: true});
			fs.writeFileSync(fullPath, '');
		}

		fs.writeFileSync(path.join(cwd, '.gitignore'), `${rule}\n`);
		const ignoredByGit = git(['check-ignore', '--no-index', '-z', '--stdin'], cwd, NAMES.join('\0'));
		const isIgnored = isGitIgnoredSync({cwd});

		for (const name of NAMES) {
			assert.strictEqual(isIgnored(path.join(cwd, name)), ignoredByGit.includes(name), `${rule} decides about ${JSON.stringify(name)}`);
		}

		const expected = relevant(git(['ls-files', '--others', '--exclude-standard', '-z'], cwd));
		assert.deepStrictEqual(relevant(globbySync('**/*', {cwd, gitignore: true, dot: true})), expected, rule);
	}
});

// An escaped character inside a bracket expression is a character of the name the expression names. The matcher read the escape as the syntax that character stands for: `a[\]]` named nothing at all, since the escape before the closing bracket left a range it could not use, and `[\^[:alpha:]]post` and `[\!]x` named the opposite of what they say, since the matcher read the two as negations.
test('an escaped character inside a bracket expression is a character of the name', () => {
	const NAMES = ['a]', 'a]x', 'ax', 'a', 'apost', 'Zpost', '!x', '^x', 'pre]post', 'sub/a]', 'a+x', 'a?x', 'a.x', 'a*x', 'a(x', 'a|x', 'a$x', 'a{x', 'a[x', 'a`x'];
	const TREE = [...NAMES, 'sub/keep.js'];

	for (const rule of [
		String.raw`a[\]]`,
		String.raw`a[\]]x`,
		String.raw`[\^[:alpha:]]post`,
		String.raw`[\!]x`,
		String.raw`[\!]]x`,
		String.raw`a[^\!]]x`,
		String.raw`[\?]x`,
		String.raw`[\.]x`,
		String.raw`[\+]x`,
		String.raw`[\*]x`,
		String.raw`[\(]x`,
		String.raw`[\|]x`,
		String.raw`[\$]x`,
		String.raw`[\{]x`,
		String.raw`[\[]x`,
		String.raw`[\`]x`,
		String.raw`[\-]x`,
		String.raw`a[\]]b[\!]c`,
		String.raw`a[\.]b[\+]c`,
	]) {
		const cwd = temporaryDirectory();
		git(['init', '-q'], cwd);
		for (const file of TREE) {
			const fullPath = path.join(cwd, file);
			fs.mkdirSync(path.dirname(fullPath), {recursive: true});
			fs.writeFileSync(fullPath, '');
		}

		fs.writeFileSync(path.join(cwd, '.gitignore'), `${rule}\n`);
		const ignoredByGit = git(['check-ignore', '--no-index', '-z', '--stdin'], cwd, NAMES.join('\0'));
		const isIgnored = isGitIgnoredSync({cwd});

		for (const name of NAMES) {
			assert.strictEqual(isIgnored(path.join(cwd, name)), ignoredByGit.includes(name), `${rule} decides about ${JSON.stringify(name)}`);
		}

		const expected = relevant(git(['ls-files', '--others', '--exclude-standard', '-z'], cwd));
		assert.deepStrictEqual(relevant(globbySync('**/*', {cwd, gitignore: true, dot: true})), expected, rule);
	}
});

// An expression that holds no separator is read the way git reads it, so nothing about it changes. The invariant is the whole one, so the rules are asked rather than the answers written down.
test('a bracket expression without a separator is read the way git reads it', () => {
	for (const rule of [
		'[ab]',
		'[!ab]',
		'a[bc]',
		'a[bc]d',
		'a[]]',
		'a[]b',
		'a[[]b',
		'a/[[:alpha:]]',
		'a/[[:digit:]]',
		// A named class takes a second `[` to open one, so this is an expression of ordinary characters.
		'[:alpha:]',
		'[:digit:]',
		'a[:alpha:]b',
		'a[z-a]',
		'a[-a]',
		'a[a-]',
		'a[b-]c',
		'[^a]b',
		String.raw`a[\]]`,
		'[ab]/c',
		'a/b[cd]',
	]) {
		const cwd = createRepository(rule);
		const ignoredByGit = git(['check-ignore', '--no-index', '-z', '--stdin'], cwd, SEPARATOR_NAMES.join('\0'));
		const isIgnored = isGitIgnoredSync({cwd});

		for (const name of SEPARATOR_NAMES) {
			assert.strictEqual(isIgnored(path.join(cwd, name)), ignoredByGit.includes(name), `${rule} decides about ${JSON.stringify(name)}`);
		}

		const expected = relevant(git(['ls-files', '--others', '--exclude-standard', '-z'], cwd));
		assert.deepStrictEqual(relevant(globbySync('**/*', {cwd, gitignore: true, dot: true})), expected, rule);
	}
});

// An expression that is never closed names nothing, so the rule names nothing. The matcher closes it with something else in the rule, and a rule that then names a path excludes a directory with it: with `[/b/a/*` the search returned nothing at all, where git returned everything.
test('an expression that is never closed names nothing', () => {
	for (const rule of [
		'[/b/a/*',
		'a[b',
		'a[b/',
		'a[b/c',
		'a[b/c/d',
		'*a[',
		'a[/b',
		'x[/y',
		'*[/',
		'[/',
		'a/[',
		'![a[b',
		'!*/[/a/*',
		String.raw`a[b\]`,
		'a[\\',
		'a[[]',
		'a[][',
		'a[b][',
		'*/[',
		'[a',
		'[[:alpha:]',
		'a/[[:alpha:]',
		String.raw`a\b[`,
		'a[b/c]d[',
		'a]b[',
		// A named class closes with `:]` of its own, which is not the expression's closing bracket, so the escape after it is a character of the expression and the expression is still open.
		String.raw`[[:alpha:]\]`,
		String.raw`a[[:alpha:]\]`,
		String.raw`x[[:alpha:]\]`,
		String.raw`pre[[:alpha:]\]post`,
		String.raw`[[:digit:]\]b`,
		String.raw`*[[:alpha:]\]`,
		String.raw`[[:alpha:]\]/`,
		// A `]` that is the first character of an expression is a character of it, not the bracket that closes it, so an expression that starts with one and stops there is never closed.
		'[]a',
		'[]ab',
		'[]a*',
		'[]a**',
		'[]a/*',
		'[]a/****',
		'[]a/b',
		'[]a/***/',
		'[!]a]',
		'[!]a',
		'[^]a]',
		'x[]a*',
		'*[]a*',
		'![]a*',
	]) {
		const cwd = createRepository(rule);
		const expected = relevant(git(['ls-files', '--others', '--exclude-standard', '-z'], cwd));
		assert.deepStrictEqual(relevant(globbySync('**/*', {cwd, gitignore: true, dot: true})), expected, rule);
	}
});

// An expression that is closed is read the way git reads it, so a rule beside one that is not closed still applies.
test('a closed expression beside one that is not still applies', () => {
	const cwd = createRepository('[/b/a/*\n*.log\n');
	fs.writeFileSync(path.join(cwd, 'drop.log'), '');
	const expected = relevant(git(['ls-files', '--others', '--exclude-standard', '-z'], cwd));
	assert.deepStrictEqual(relevant(globbySync('**/*', {cwd, gitignore: true, dot: true})), expected);
});

// Every character a name can hold, asked of git as the first character of a bracket expression. The characters that need spelling are a small handful, but a rule is written by a person with no way to know which they are, so the whole set of them is asked rather than the ones known to be awkward. Upper case is left out: a file system holds a name and its lower case partner as one file. A separator is left out too, since a name cannot hold one.
test('a bracket expression names every character a name can hold', () => {
	const problems = [];
	for (let code = 1; code < 128; code++) {
		const character = String.fromCodePoint(code);
		if (character === '/' || (code >= 65 && code <= 90)) {
			continue;
		}

		const rule = `[${character}a]`;
		const files = [character + 'a', 'a', 'b', 'ab', 'keep.js', 'sub/' + character + 'a', 'sub/a'];
		const cwd = temporaryDirectory();
		git(['init', '-q'], cwd);
		for (const file of files) {
			const fullPath = path.join(cwd, file);
			fs.mkdirSync(path.dirname(fullPath), {recursive: true});
			fs.writeFileSync(fullPath, '');
		}

		fs.writeFileSync(path.join(cwd, '.gitignore'), `${rule}\n`);
		const expected = relevant(git(['ls-files', '--others', '--exclude-standard', '-z'], cwd));
		const isIgnored = isGitIgnoredSync({cwd});
		for (const file of files) {
			if (isIgnored(path.join(cwd, file)) !== !expected.includes(file)) {
				problems.push(`${rule} decides about ${JSON.stringify(file)}`);
			}
		}

		// No name that begins with a line break or a carriage return comes back from the search, whatever the rules say, so the answer for those is left out of what is compared here.
		const hasLeadingLineEnd = file => /^[\n\r]/u.test(file.split('/').at(-1));
		const comparable = expected.filter(file => !hasLeadingLineEnd(file));
		const actual = relevant(globbySync('**/*', {cwd, gitignore: true, dot: true})).filter(file => !hasLeadingLineEnd(file));
		if (JSON.stringify(actual) !== JSON.stringify(comparable)) {
			problems.push(`${rule} returns ${JSON.stringify(actual)} where git returns ${JSON.stringify(comparable)}`);
		}
	}

	assert.deepStrictEqual(problems, [], problems.length + ' problem(s)');
});

// A bracket expression in git is a set of single bytes, so the only name it can match is a name of exactly one ASCII character. The matcher read a set as a set of characters, and one character is one code unit however many bytes it takes to write it down, so `[!a]` went on to name the single character `é` and the single character `日` along with the single characters git names. A set that negates excludes the characters past the last ASCII one, which is what leaves it naming only what git has it name. Beside a star the star takes the other bytes of such a character, which `gitignore-vs-git.js` checks.
test('a bracket expression names one ASCII character and nothing else', () => {
	const names = ['a', 'b', 'z', 'ab', 'é', 'ü', '日', '😀', 'aé', 'a/é', 'a/b'];

	for (const [rule, expected] of [
		['[!a]', ['a/b', 'b', 'z']],
		['[^a]', ['a/b', 'b', 'z']],
		['[!a-z]', []],
		['[a]', ['a', 'a/b', 'a/é']],
		['[ab]', ['a', 'a/b', 'a/é', 'b']],
		['[!é]', ['a', 'a/b', 'a/é', 'b', 'z']],
	]) {
		const cwd = createRepository(rule);
		const ignoredByGit = git(['check-ignore', '--no-index', '-z', '--stdin'], cwd, names.join('\0'));
		assert.deepStrictEqual(ignoredByGit.sort(), expected.sort(), `git reads ${rule} as naming ${JSON.stringify(expected)}`);

		const isIgnored = isGitIgnoredSync({cwd});
		for (const name of names) {
			assert.strictEqual(
				isIgnored(path.join(cwd, name)),
				ignoredByGit.includes(name),
				`${rule} decides about ${JSON.stringify(name)}`,
			);
		}
	}
});

// A named class inside a bracket expression closes with a bracket of its own, which is not the one that closes the expression: `[[:alpha:]]` is a set of the letters, not a set of `[ : a l p h` followed by a `]`. The reader took the `]` of the named class for the one that closes the expression, so `[!\*[:alpha:]/**]` closed at the `]` of `[:alpha:]` and left `/**]` outside it, which the next step then folded back in: the expression came out as one naming the letters rather than as one negating them, and the rule excluded every name beginning with a letter.
test('a named class inside a bracket expression is a part of it', () => {
	// A name of `:` is left out: `git check-ignore` reads a rule holding nothing but a space as naming it.
	const names = ['1', '[', '_', 'a', 'ab', 'z', 'q1', 'alpha', 'x/1', 'x/a'];
	const rule = String.raw`[!\*[:alpha:]/**]*`;
	const cwd = createRepository(rule);
	const ignoredByGit = git(['check-ignore', '--no-index', '-z', '--stdin'], cwd, names.join('\0'));
	assert.deepStrictEqual(ignoredByGit.sort(), ['1', '[', '_']);

	const isIgnored = isGitIgnoredSync({cwd});
	for (const name of names) {
		assert.strictEqual(
			isIgnored(path.join(cwd, name)),
			ignoredByGit.includes(name),
			`${rule} decides about ${JSON.stringify(name)}`,
		);
	}
});

// A `[` inside a set is a character of it and not the start of another, and the matcher read it as the start of one, so `[[]` came out as a set of nothing. A `-` is a character of the set too wherever it is not the range between two characters, and the matcher read it as the operator, so `[!-a]` came out as a range of its members where git reads a set of the two of them and negates it.
test('a set names a bracket and a dash of its own', () => {
	const names = ['[', ']', '-', '!', 'a', 'b', 'keep.js'];

	for (const [rule, expected] of [
		['[[]', ['[']],
		['[![]', ['!', '-', ']', 'a', 'b']],
		['[a[]', ['[', 'a']],
		['[]]', [']']],
		['[a-]', ['-', 'a']],
		['[-a]', ['-', 'a']],
		['[!-a]', ['!', '[', ']', 'b']],
		['[^a-]', ['!', '[', ']', 'b']],
		['[^-]', ['!', '[', ']', 'a', 'b']],
	]) {
		const cwd = createRepository(rule);
		const ignoredByGit = git(['check-ignore', '--no-index', '-z', '--stdin'], cwd, names.join('\0'));
		assert.deepStrictEqual(ignoredByGit.sort(), expected.sort(), `git reads ${rule} as naming ${JSON.stringify(expected)}`);

		const isIgnored = isGitIgnoredSync({cwd});
		for (const name of names) {
			assert.strictEqual(
				isIgnored(path.join(cwd, name)),
				ignoredByGit.includes(name),
				`${rule} decides about ${JSON.stringify(name)}`,
			);
		}
	}
});

// A range whose end comes before its start is not a range in git: `[z-a]` names `z` and nothing else, and `[^z-a]` names every character but `z`. The matcher dropped such a range whole, so a set that names one came out naming nothing, and a set that negates one came out naming `z` along with the rest.
test('a range whose end comes before its start names its start', () => {
	const names = ['a', 'b', 'm', 'x', 'y', 'z', '0', '5', '-', '_', '!', 'é'];

	for (const [rule, expected] of [
		['[z-a]', ['z']],
		['[^z-a]', ['!', '-', '0', '5', '_', 'a', 'b', 'm', 'x', 'y']],
	]) {
		const cwd = createRepository(rule);
		const ignoredByGit = git(['check-ignore', '--no-index', '-z', '--stdin'], cwd, names.join('\0'));
		assert.deepStrictEqual(ignoredByGit.sort(), expected.sort(), `git reads ${rule} as naming ${JSON.stringify(expected)}`);

		const isIgnored = isGitIgnoredSync({cwd});
		for (const name of names) {
			assert.strictEqual(
				isIgnored(path.join(cwd, name)),
				ignoredByGit.includes(name),
				`${rule} decides about ${JSON.stringify(name)}`,
			);
		}
	}
});

// A named class inside a bracket expression is a set of the characters it stands for, and one whose name is not a class a set can hold stands for nothing: `[[:ascii:]]` came out a set of the seven characters of `[:ascii:` with a `]` of its own beside it, which excluded `a]`, where git has the rule name no path at all. A named class takes a second `[` to open one, so `[:ascii:]` on its own is an expression of ordinary characters and is left as it is.
test('a named class whose name is not a class stands for nothing', () => {
	const names = ['a', 'b', 'f', 'o', 'z', 'l', 'p', 'h', '0', '_', 'a]', 'ab', 'keep.js', 'lpha:'];

	for (const [rule, expected] of [
		['[[:ascii:]]', []],
		['[[:ALPHA:]]', []],
		['[[:alpha1:]]', []],
		['[[:al pha:]]', []],
		['[[:word:]]', []],
		['a[[:foo:]]', []],
		['[:ascii:]', ['a']],
		['[[:alpha:]]', ['a', 'b', 'f', 'h', 'l', 'o', 'p', 'z']],
		['[[:alpha:]]b', ['ab']],
		['[[:digit:]]', ['0']],
		['[a[:digit:]]', ['a', '0']],
	]) {
		const cwd = createRepository(rule);
		const ignoredByGit = git(['check-ignore', '--no-index', '-z', '--stdin'], cwd, names.join('\0'));
		assert.deepStrictEqual(ignoredByGit.sort(), expected.sort(), `git reads ${rule} as naming ${JSON.stringify(expected.sort())}`);

		const isIgnored = isGitIgnoredSync({cwd});
		for (const name of names) {
			assert.strictEqual(
				isIgnored(path.join(cwd, name)),
				ignoredByGit.includes(name),
				`${rule} decides about ${JSON.stringify(name)}`,
			);
		}
	}
});

// A `//` that is a pair of separators is a segment no path holds, and a rule holding one names no path. A `//` inside a bracket expression is not a pair of separators at all: the expression reaches past it to the bracket that closes it, so `[a//b]` is a set of `a` and `b` and the rule names every name of one of them. The pair was asked of the rule as it is written, so the rule was dropped as one naming nothing and named nothing, where git names a name and every directory below it.
test('a pair of separators inside a bracket expression is not a segment', () => {
	for (const rule of ['[a//b]', '[a//b]*', 'a[a//b]', '[a//b]c', '[[:alpha:]//a//b/**/[[:lower:]]', '[!a//b]', '[a//b/c]', 'a//b', 'a[//]b', 'a[/]//b']) {
		const cwd = createRepository(rule);
		const ignoredByGit = git(['check-ignore', '--no-index', '-z', '--stdin'], cwd, SEPARATOR_NAMES.join('\0'));

		const isIgnored = isGitIgnoredSync({cwd});
		for (const name of SEPARATOR_NAMES) {
			assert.strictEqual(
				isIgnored(path.join(cwd, name)),
				ignoredByGit.includes(name),
				`${rule} decides about ${JSON.stringify(name)}`,
			);
		}
	}

	// A set of `a` and `b` names a name of one of them, which the rule is no longer read as naming nothing.
	const cwd = createRepository('[a//b]');
	const ignoredByGit = git(['check-ignore', '--no-index', '-z', '--stdin'], cwd, SEPARATOR_NAMES.join('\0'));
	assert.deepStrictEqual(ignoredByGit.sort(), ['a', 'a/', 'a/b', 'a/b/', 'a/x', 'a/x/', 'b', 'b/']);
	const expected = relevant(git(['ls-files', '--others', '--exclude-standard', '-z'], cwd));
	assert.deepStrictEqual(relevant(globbySync('**/*', {cwd, gitignore: true, dot: true})), expected);
});

// A set the separator was all of is a set of no character, and a set of no character names no path, which is what git matches with `[!]`, `[^]`, `[]`, `[/]` and `[//]`. A set that negates is the one thing that is not that: `!/` is a set of every character but the separator, and it names every name of one character, which is what `[!/]` does in git. Taking the separator out left a negated set with nothing in it, and the matcher read an escape it had already written as its closing bracket, so the set named the characters around a digit and named a name beginning with `0` none of the time.
test('a bracket expression that is all separator, negated or not', () => {
	// The names a set of one character can name, and the ones beside them that a set with a character written into it excludes, since a name beginning with the digit zero is the one the set read as an escape around its own closing bracket used to leave out.
	const SHAPES = [...SEPARATOR_NAMES, '0', '0/', '0a', '0/a.js', ']', ']/', ']a', ']/a.js', '!', '!/', '!a', '!/a.js', 'a0', 'a/a0', 'ab', 'aa', '-a', 'a/b0', 'x/aa'];

	for (const rule of ['[!/]', '[^/]', '[/]', '[//]', '[]', '[!]', '[^]', 'x[!/]y', '[!/]x', 'a[!/]b', '[!/]', '[!/][ab]', '[!/]/**/[ab]', '[/][ab]', 'x[!/][ab]y']) {
		const cwd = createRepository(rule);
		const ignoredByGit = git(['check-ignore', '--no-index', '-z', '--stdin'], cwd, SHAPES.join('\0'));

		const isIgnored = isGitIgnoredSync({cwd});
		for (const name of SHAPES) {
			assert.strictEqual(
				isIgnored(path.join(cwd, name)),
				ignoredByGit.includes(name),
				`${rule} decides about ${JSON.stringify(name)}`,
			);
		}

		const expected = relevant(git(['ls-files', '--others', '--exclude-standard', '-z'], cwd));
		assert.deepStrictEqual(relevant(globbySync('**/*', {cwd, gitignore: true, dot: true})), expected, rule);
	}
});

// A run of stars is a globstar where it is a whole segment of the rule, and a separator a backslash escapes is a separator, so `**\/a` is the globstar `**` and the name `a`, and it names `d1/a` and `d1/s1/a` alike. The run was read against the character right after it, which was the backslash, so the run came out as the one wildcard it is not: the rule reached the matcher as `*/a` and took everything below the first directory out of the results, which git keeps.
test('a run of stars beside an escaped separator is still a whole segment', () => {
	// The names are asked without a trailing separator: a directory asked with one is a question of its own, and a rule of this shape answers it as git does whichever the shape is.
	const names = [...SEPARATOR_NAMES, ...SEPARATOR_TREE].filter(name => !name.endsWith('/'));

	for (const rule of [String.raw`**\/*`, String.raw`**\/?`, String.raw`a\/**`, String.raw`x\/**`, String.raw`b\/**`, String.raw`**\/**`, String.raw`a**\/b`, String.raw`a\/x\/**`]) {
		const cwd = createRepository(rule);
		const ignoredByGit = git(['check-ignore', '--no-index', '-z', '--stdin'], cwd, names.join('\0'));

		const isIgnored = isGitIgnoredSync({cwd});
		for (const name of names) {
			assert.strictEqual(isIgnored(path.join(cwd, name)), ignoredByGit.includes(name), `${rule} decides about ${JSON.stringify(name)}`);
		}

		const expected = relevant(git(['ls-files', '--others', '--exclude-standard', '-z'], cwd));
		assert.deepStrictEqual(relevant(globbySync('**/*', {cwd, gitignore: true, dot: true})), expected, rule);
	}
});

// A set that negates is not emptied by taking the separator out of it: `[!/]` is a set of every character but the separator, and there is a character of a name on either side of every one of them. The set was read as a set of nothing once the separator was gone, since a negated set with nothing in it names no path, and the rule named nothing where git names every name of one character. The separator is left in a set that negates, where the characters a name cannot hold are already spelled into it, and only taken out of one that does not.
test('a bracket expression that negates keeps naming every character but the separator', () => {
	for (const rule of ['[!/]', '[^/]', '[!/]*', '[^/]*', '[!/]x']) {
		const cwd = createRepository(rule);
		const ignoredByGit = git(['check-ignore', '--no-index', '-z', '--stdin'], cwd, SEPARATOR_NAMES.join('\0'));

		const isIgnored = isGitIgnoredSync({cwd});
		for (const name of SEPARATOR_NAMES) {
			assert.strictEqual(
				isIgnored(path.join(cwd, name)),
				ignoredByGit.includes(name),
				`${rule} decides about ${JSON.stringify(name)}`,
			);
		}
	}
});

// A separator a backslash escapes is a member of a set, not a separator in the path, so it says nothing about a pair of separators. The checks that ask a rule whether it holds one, or a `.` or `..` segment, have to look past the sets, or they drop a rule git still matches: `[a\/\/]b` is a set of `a`, a separator and `b`, which names `ab`, and the rule was read as one holding a separator no name can hold.
test('an escaped separator and a dot inside a set are members of it', () => {
	for (const rule of [
		String.raw`[a\/\/]b`,
		String.raw`[a/\/]b`,
		String.raw`[a\/]b`,
		String.raw`[ab\/]c`,
		String.raw`[x/a\/]b`,
		String.raw`x[a/\/]b`,
		'[a/./]b',
		'[a/../]b',
		'[a//]b',
		// A separator taken out of a set that has members of its own leaves the backslash escaping whatever follows it, so `[a\/]` came out as a set of `a` and `]`.
		String.raw`[a\/]`,
		String.raw`[*\/]`,
		String.raw`[[\/]`,
		String.raw`[!\/]`,
		String.raw`[^\/]`,
		// A set that opens with a separator holds its `!` or `^` as a member, and taking the separator out made that sign the first character, so `[/!]` came out as a set of everything but `]`.
		'[/!]',
		'[/^]',
		'[/!a]',
		String.raw`[\/!]`,
		'[//^a]',
	]) {
		// The names a set of a bracket and a separator settles between, since the separator is taken out of the set and what is left is a bracket beside the members the set had.
		const SHAPES = [']', '[]', 'a]', '[a', 'a[', '[', '!]', 'a!', '!a', 'a', 'ab', '*', 'a!b', '!', '^', 'b', '^a'];
		const names = [...SEPARATOR_NAMES, ...SEPARATOR_TREE, ...SHAPES];
		const cwd = createRepository(rule);
		const ignoredByGit = git(['check-ignore', '--no-index', '-z', '--stdin'], cwd, names.join('\0'));

		const isIgnored = isGitIgnoredSync({cwd});
		for (const name of names) {
			assert.strictEqual(isIgnored(path.join(cwd, name)), ignoredByGit.includes(name), `${rule} decides about ${JSON.stringify(name)}`);
		}

		const expected = relevant(git(['ls-files', '--others', '--exclude-standard', '-z'], cwd));
		assert.deepStrictEqual(relevant(globbySync('**/*', {cwd, gitignore: true, dot: true})), expected, rule);
	}
});

// A sweep of the shapes a bracket expression can take, each asked of git over a tree of names of one character, which is every name a set can decide about: ranges with an escaped or reversed end, a `-` or `]` at either end of a set or of a range, named classes beside ranges and other characters, sets that negate a range holding the separator, and escapes and wildcards beside the sets.
test('a bracket expression decides what git decides over every name of one character', () => {
	const characters = ['a', 'b', 'z', '0', '9', ']', '[', '!', '^', '-', '\\', '*', '?', ' ', ':', '_', '#', '\t', ',', '{', '}'];
	const tree = [
		...characters.map(character => `t${character}`),
		...characters,
		...characters.map(character => `d/${character}`),
		'dd',
		'd/dd',
		'ab',
		'aa',
		'ba',
		'a]',
		'[a]',
		'a-b',
		'a.b',
		'.a',
		'a ',
		'a\t',
		'x/a/b',
		'x/y/a',
		'x/ab',
		'e/f/g',
		'ac/c',
		'a b/c',
		'd/x/a',
	];

	const cwd = temporaryDirectory();
	git(['init', '-q'], cwd);
	for (const file of tree) {
		const fullPath = path.join(cwd, file);
		fs.mkdirSync(path.dirname(fullPath), {recursive: true});
		fs.writeFileSync(fullPath, '');
	}

	const problems = [];
	for (const rules of [
		String.raw`[\^-a]`,
		// A star inside a set is a member of it, not part of a run of stars beside it.
		't[a-**]',
		't[!-**]',
		't[b-***]',
		'**[*]**/a',
		String.raw`[a-\z]`,
		String.raw`[\a-\z]`,
		'[:9--]',
		String.raw`[\/--,]`,
		'/[!^--]',
		String.raw`[]-\9]`,
		'd[,-z][,-[*]/',
		String.raw`[0-\9]`,
		String.raw`[\0-9]`,
		String.raw`[!\^-a]`,
		String.raw`***[\^-a]`,
		'x[.-0]a',
		'x[!-0]a',
		'd[+-0]',
		'[--z]',
		'[a--]',
		'[!--z]',
		'[a-c-z]',
		'[!a-c-z]',
		'[*--]',
		String.raw`[\--a]`,
		String.raw`[a-\-]`,
		'[--]',
		'[!--]',
		String.raw`[\]-a]`,
		'[[-a]',
		'[a-[]',
		'[!]-a]',
		'[]-a]',
		String.raw`[\\-a]`,
		'd[[:graph:]]',
		'd[[:print:]]',
		'd[[:punct:]]',
		'x[[:graph:]]a',
		'd[ -~]',
		'd[[:graph:][:space:]]',
		'[[:digit:]-z]',
		'[a-[:digit:]]',
		'[![:digit:]-z]',
		'[[:alpha:]]',
		'[[:alpha:]',
		'[[:alpha:]x',
		'[[:alph]',
		'[[:]',
		'[[:x]',
		'[a[:]',
		'[[:alpha:]-]',
		'[!/-[^}]',
		'[!/-[]',
		'[!/-Z]',
		'[!.-[]',
		'[!0-[]',
		'[!0-Z]',
		'[!0-9]',
		String.raw`x[\/]a`,
		String.raw`x[a\/]a`,
		String.raw`x[\/a]a`,
		String.raw`d[\/]`,
		'x[/]a',
		'x[a/]a',
		String.raw`\[a]`,
		String.raw`\[a\]`,
		String.raw`[a\]`,
		String.raw`\!`,
		String.raw`\#`,
		String.raw`!\!`,
		String.raw`a \ `,
		String.raw`a\ \ `,
		'a\\\t',
		String.raw`\ `,
		'[ ]',
		'a[ ]',
		String.raw`a[\ ]`,
		String.raw`a\[\ ]`,
		String.raw`d/\*`,
		String.raw`d/\?`,
		String.raw`d/[\*]`,
		'd/[*]',
		'd/[?]',
		'd/*\\',
		'[[]',
		'[[]]',
		'[]]',
		'[]',
		'[!]]',
		'[!]a]',
		'[a-]',
		'[-a]',
		'[!-a]',
		'[!a-]',
		'x/**/',
		'x/**/*',
		'**/a/**',
		String.raw`**\/a`,
		String.raw`a/**\/`,
		String.raw`x/\**`,
		String.raw`x/*\*`,
		String.raw`x/\*\*/`,
		'***/a',
		'!x/a\nx/*',
		'x/*\n!x/a',
		'x/*\n!x/a/',
		'x/\n!x/a',
		'*\n!*/\n!*/a',
		'*\n!/d\n!/d/*',
		'a\t',
		'a[\t]',
	]) {
		fs.writeFileSync(path.join(cwd, '.gitignore'), `${rules}\n`);
		const expected = relevant(git(['ls-files', '--others', '--exclude-standard', '-z'], cwd));
		const actual = relevant(globbySync('**', {cwd, gitignore: true, dot: true}));
		if (JSON.stringify(actual) !== JSON.stringify(expected)) {
			problems.push(`${JSON.stringify(rules)} returns ${JSON.stringify(actual)} where git returns ${JSON.stringify(expected)}`);
		}

		const isIgnored = isGitIgnoredSync({cwd});
		const kept = relevant(tree.filter(file => !isIgnored(path.join(cwd, file))));
		if (JSON.stringify(kept) !== JSON.stringify(expected)) {
			problems.push(`${JSON.stringify(rules)} keeps ${JSON.stringify(kept)} in the predicate where git keeps ${JSON.stringify(expected)}`);
		}
	}

	assert.deepStrictEqual(problems, [], `${problems.length} problem(s)`);
});
