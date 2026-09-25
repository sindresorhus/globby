import {execFileSync} from 'node:child_process';
import process from 'node:process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {temporaryDirectory} from 'tempy';
import {
	globby,
	globbySync,
	globbyStream,
	isGitIgnored,
	isGitIgnoredSync,
	isIgnoredByIgnoreFiles,
} from '../index.js';
import {GITIGNORE_FILES_PATTERN} from '../ignore.js';
import {runGlobby} from './_utilities.js';

// Git must see exactly what globby sees: only the repository's own ignore files. Neutralize system/global config and the default user ignore file so the oracle is deterministic on any machine (globby does not read those unless `globalGitignore` is set).
const isolatedHome = temporaryDirectory();
const gitEnvironment = {
	...process.env,
	HOME: isolatedHome,
	XDG_CONFIG_HOME: isolatedHome,
	GIT_CONFIG_GLOBAL: '/dev/null',
	GIT_CONFIG_SYSTEM: '/dev/null',
};

const git = (arguments_, cwd) => execFileSync('git', arguments_, {
	cwd,
	encoding: 'utf8',
	env: gitEnvironment,
});

const writeFile = (cwd, filePath, content) => {
	const fullPath = path.join(cwd, filePath);
	fs.mkdirSync(path.dirname(fullPath), {recursive: true});
	fs.writeFileSync(fullPath, content);
};

const createRepository = ({gitignore, files = [], directories = []}) => {
	const cwd = temporaryDirectory();
	git(['init', '-q'], cwd);

	const ignoreFiles = typeof gitignore === 'string' ? {'.gitignore': gitignore} : gitignore;
	for (const [filePath, content] of Object.entries(ignoreFiles)) {
		writeFile(cwd, filePath, content);
	}

	for (const directory of directories) {
		fs.mkdirSync(path.join(cwd, directory), {recursive: true});
	}

	for (const file of files) {
		writeFile(cwd, file, '');
	}

	return cwd;
};

// The oracle: exactly the files git itself considers present and not ignored. NUL-separated, so a name that needs quoting is reported as itself.
const gitLsFiles = cwd => git(['ls-files', '--others', '--exclude-standard', '-z'], cwd)
	.split('\0')
	.filter(Boolean);

const relevant = files => files
	.map(String)
	.filter(file => !file.startsWith('.git/') && !file.endsWith('.gitignore'))
	.sort();

// Point globby and git at the same user-level config, so both read one global ignore file, and hand back the environment to run git in. The config sits in a directory of its own, so a relative `core.excludesfile` names a file there that is not the one git reads from the working tree.
const useGlobalGitignore = (t, content, {relative = false} = {}) => {
	const configDirectory = temporaryDirectory();
	const configFile = path.join(configDirectory, '.gitconfig');
	const excludesFile = path.join(configDirectory, 'excludes');
	fs.writeFileSync(excludesFile, content);
	fs.writeFileSync(configFile, `[core]\n\texcludesfile = ${relative ? 'excludes' : excludesFile}\n`);

	const original = process.env.GIT_CONFIG_GLOBAL;
	process.env.GIT_CONFIG_GLOBAL = configFile;
	t.after(() => {
		if (original === undefined) {
			delete process.env.GIT_CONFIG_GLOBAL;
		} else {
			process.env.GIT_CONFIG_GLOBAL = original;
		}
	});

	return {configDirectory, excludesFile, environment: {...gitEnvironment, GIT_CONFIG_GLOBAL: configFile}};
};

/**
Assert globby (async, sync and stream) returns exactly what `git ls-files` reports.
@param {string} title - The case name included in the test title.
@param {{gitignore: string, files?: string[], directories?: string[]}} fixture - The ignore rules and entries in the test repository.
*/
const matchesGit = (title, fixture) => {
	test(`matches \`git ls-files\`: ${title}`, async () => {
		const cwd = createRepository(fixture);
		const expected = relevant(gitLsFiles(cwd));
		const options = {cwd, gitignore: true, dot: true};

		assert.deepStrictEqual(relevant(await globby('**/*', options)), expected, 'globby() differs from `git ls-files`');
		assert.deepStrictEqual(relevant(globbySync('**/*', options)), expected, 'globbySync() differs from `git ls-files`');
		assert.deepStrictEqual(relevant(await globbyStream('**/*', options).toArray()), expected, 'globbyStream() differs from `git ls-files`');
	});
};

// Cases the traversal-pruning optimization must get right. An ignored directory may only be skipped wholesale when nothing inside it can be re-included; skipping too much silently drops files.

matchesGit('ignored directory, with an unrelated negation present', {
	gitignore: 'build/\n*.log\n!keep.log\n',
	files: ['app.js', 'keep.log', 'debug.log', 'build/out.js', 'build/nested/deep.js'],
});

matchesGit('negation cannot re-include beneath an ignored directory', {
	gitignore: 'build/\n!build/keep.js\n',
	files: ['app.js', 'build/keep.js', 'build/out.js'],
});

matchesGit('negation re-includes when only the directory contents are ignored', {
	gitignore: 'build/*\n!build/keep.js\n',
	files: ['app.js', 'build/keep.js', 'build/out.js'],
});

// `foo/**` names everything inside the directory foo and not a file called foo, which git keeps. The prune built from it is matched by fast-glob against a file of that name as well, so the file was skipped and never reached the filter that would have kept it.
matchesGit('globstar contents rule beside a same-named file', {
	gitignore: 'foo/**\n',
	files: ['app.js', 'foo'],
});

test('globstar contents rule beside a same-named directory', async () => {
	const cwd = createRepository({
		gitignore: 'foo/**\n',
		files: ['app.js', 'foo/keep.js'],
	});

	assert.deepStrictEqual(await globby('**', {cwd, gitignore: true, onlyFiles: false}), ['app.js', 'foo']);
});

// A rule that names a directory matches only the form of a path that ends in a separator, and so does a negation that re-includes one. Asking both forms and letting either one exclude the path dropped the directory the rules put back, so a directory git keeps was missing from the results.
test('a directory a negation re-includes is a result', async () => {
	const cwd = createRepository({
		gitignore: {'build/.gitignore': '**\n!**/\n'},
		files: ['top.js', 'build/other.js', 'build/sub/file.js'],
	});

	// Git keeps `build` and `build/sub` and ignores the files below them.
	const withDirectories = await runGlobby('**', {cwd, gitignore: true, onlyFiles: false});
	assert.deepStrictEqual(withDirectories.sort(), ['build', 'build/sub', 'top.js']);
	assert.deepStrictEqual(await runGlobby('**', {cwd, gitignore: true}), ['top.js']);

	// The predicate agrees, asked with the separator that says the path is a directory.
	assert.strictEqual(isGitIgnoredSync({cwd})('build/sub/'), false);
});

matchesGit('nested gitignore inside a directory whose contents are ignored', {
	gitignore: {
		'.gitignore': 'foo/*\n',
		'foo/.gitignore': '!keep.js\n',
	},
	files: ['app.js', 'foo/keep.js', 'foo/drop.js'],
});

matchesGit('nested gitignore inside a directory matched by a globstar contents rule', {
	gitignore: {
		'.gitignore': 'foo/**\n',
		'foo/.gitignore': '!keep.js\n',
	},
	files: ['app.js', 'foo/keep.js', 'foo/drop.js'],
});

// Unlike the `foo/*` and `foo/**` cases above, a full directory rule (`dist/`) excludes the directory itself, so git never reads `dist/.gitignore` and its negation cannot rescue anything.
matchesGit('nested gitignore inside a fully-ignored directory cannot rescue files', {
	gitignore: {
		'.gitignore': 'dist/\n',
		'dist/.gitignore': '!keep.js\n',
	},
	files: ['app.js', 'dist/keep.js', 'dist/drop.js'],
});

// A rule of nothing but a globstar and a separator re-includes every directory below its own ignore file, which is not the directory holding that file. Rebased next to the directory it came from, the rule named that directory as well, so it undid the rule that had excluded it and every file below it came back with it.
matchesGit('negated every-directory rule under an ignored directory', {
	gitignore: {
		'.gitignore': 'x.txt/\n',
		'x.txt/.gitignore': '!**/\n',
	},
	files: ['app.js', 'x.txt/keep.js', 'x.txt/nested/deep.js'],
});

matchesGit('negated every-directory rule under an every-directory rule', {
	gitignore: {
		'.gitignore': '**/\n',
		'x.txt/.gitignore': '!**/\n',
	},
	files: ['app.js', 'x.txt/keep.js', 'x.txt/nested/deep.js'],
});

// The rule re-includes every directory below its own ignore file, at every depth, so a directory that a rule above excludes is re-included too and the file below it is kept. Rebased as the immediate children only, it stopped one level short and the file below such a directory stayed excluded.
matchesGit('negated every-directory rule reaches a directory the rules above exclude', {
	gitignore: {
		'.gitignore': '*.txt\n',
		'deep/.gitignore': '!**/\n',
	},
	files: ['app.js', 'deep/other.txt', 'deep/keep.js', 'deep/nested/notes.txt/keep.md', 'deep/nested/notes.txt/report.txt', 'deep/nested/other.txt/keep.md'],
});

matchesGit('negated every-directory rule that has nothing to undo', {
	gitignore: {
		'.gitignore': '*.log\n',
		'x.txt/.gitignore': '!**/\n',
	},
	files: ['app.js', 'app.log', 'x.txt/keep.js', 'x.txt/nested/deep.js'],
});

test('nested gitignore remains discoverable with mixed ignore-file search', async () => {
	const cwd = createRepository({
		gitignore: {
			'.gitignore': 'foo/*\n',
			'foo/.gitignore': '!keep.js\n',
		},
		files: ['app.js', 'foo/keep.js', 'foo/drop.js'],
	});
	writeFile(cwd, '.customignore', '');

	const options = {
		cwd,
		gitignore: true,
		ignoreFiles: '**/.customignore',
		dot: true,
	};
	const expected = relevant(gitLsFiles(cwd));

	assert.deepStrictEqual(relevant(await globby('**/*', options)), expected);
	assert.deepStrictEqual(relevant(globbySync('**/*', options)), expected);
	assert.deepStrictEqual(relevant(await globbyStream('**/*', options).toArray()), expected);
});

matchesGit('directory un-ignored by a later negation', {
	gitignore: 'temp/\n!temp/\n',
	files: ['app.js', 'temp/file.js'],
});

matchesGit('re-included subdirectory of an ignored directory', {
	gitignore: 'node_modules/*\n!node_modules/custom/\n',
	files: ['index.js', 'node_modules/react/index.js', 'node_modules/custom/index.js', 'node_modules/custom/lib/deep.js'],
});

matchesGit('bare directory name without trailing slash', {
	gitignore: 'dist\n!dist/keep.js\n',
	files: ['app.js', 'dist/keep.js', 'dist/out.js'],
});

matchesGit('anchored directory pattern', {
	gitignore: '/build\n',
	files: ['build/out.js', 'src/build/keep.js', 'app.js'],
});

matchesGit('anchored directory pattern with trailing slash', {
	gitignore: '/build/\n',
	files: ['build/out.js', 'src/build/keep.js', 'app.js'],
});

// A separator anchors the rule to the .gitignore's directory, and the `**` in the middle must stay a wildcard segment when the rule is resolved into a cwd-relative prune pattern.
matchesGit('anchored directory pattern with a mid-pattern globstar', {
	gitignore: 'src/**/cache/\n',
	files: ['app.js', 'src/a/cache/out.js', 'src/b/c/cache/data.js', 'other/cache/keep.js'],
});

// A trailing slash makes the rule match directories only, so it says nothing about a file that happens to have the same name somewhere else.
matchesGit('directory rule beside a same-named file', {
	gitignore: 'a/\n',
	files: ['app.js', 'a/keep.js', 'a/deep/keep.js', 'foo/a', 'foo/b.txt', 'foo/deep/a'],
});

matchesGit('anchored directory rule beside a same-named file', {
	gitignore: '/build/\n',
	files: ['app.js', 'build/out.js', 'build/deep/out.js', 'src/build', 'src/build.txt'],
});

matchesGit('any-depth directory rule beside a same-named file', {
	gitignore: '**/cache/\n',
	files: ['app.js', 'cache/out.js', 'a/cache/out.js', 'a/b/cache/deep/out.js', 'a/cache.txt'],
});

matchesGit('directory rule with a globstar prefix beside a same-named file', {
	gitignore: '**/build/\n',
	files: ['app.js', 'build/out.js', 'build/deep/out.js', 'a/build', 'a/src/build.txt'],
});

// A rule that ends in a separator names a directory, so the file of that same name at the top of the tree is not one of the paths it says anything about, while the directory of that name deeper down still is. The prune built from the rule used to match the file as well, and the search dropped it before the filter that would have kept it ever saw it. See https://github.com/sindresorhus/globby/issues/282
matchesGit('top-level file beside a directory-only rule naming it', {
	gitignore: 'build/\n',
	files: ['app.js', 'build', 'src/build/out.js'],
});

// `**/` names every directory, so only what is inside one is ignored, never a top-level file.
matchesGit('bare globstar directory rule', {
	gitignore: '**/\n',
	files: ['app.js', 'a.txt', 'a/b.js', 'a/b/c.js', 'z/y/x.txt'],
});

// `a/**/` names the directories below `a`, not `a` itself, so the files directly in `a` are kept and only what is below one of its directories is ignored.
matchesGit('directory rule ending in a globstar', {
	gitignore: 'a/**/\n',
	files: ['app.js', 'a/keep.js', 'a/drop.txt', 'a/deep/keep.js', 'a/deep/deeper/keep.js', 'b/a/keep.js'],
});

// The directory a rule names can be a glob, and the files beside a directory it matches are still kept: `a*/` reaches `ab` and `aa`, and neither has its own files ignored.
matchesGit('directory rule ending in a globstar behind a glob', {
	gitignore: 'a*/**/\n',
	files: ['app.js', 'a/keep.js', 'aa/keep.js', 'ab/keep.js', 'aa/deep/keep.js', 'ab/deep/keep.js', 'b/keep.js'],
});

matchesGit('directory rule ending in a globstar behind a character class', {
	gitignore: '[ab]*/**/\n',
	files: ['app.js', 'a/keep.js', 'ab/keep.js', 'a/deep/keep.js', 'ab/deep/keep.js', 'c/deep/keep.js'],
});

// A run of globstars at the end of a rule is one level of directory and not several. Collapsing the whole run to a single star lost a level: `**/**/` reached one directory further than `**/` does, so `?**/**/` named the directories one level above the ones git names, and took the files in them with it.
matchesGit('directory rule ending in a run of globstars after a name', {
	gitignore: '?**/**/\n',
	files: ['q/keep.js', 'qq/keep.js', 'qqq/keep.js', 'q/r/keep.js', 'qq/r/keep.js', 'q/r/s/keep.js', 'keep.js'],
});

matchesGit('directory rule ending in three globstars after a name', {
	gitignore: '?**/**/**/\n',
	files: ['q/keep.js', 'qq/keep.js', 'q/r/keep.js', 'qq/r/keep.js', 'q/r/s/keep.js', 'keep.js'],
});

// A run of more than two stars at the end of a rule is a globstar, as it is anywhere else in a rule. The pattern the rule was turned into for the search was left as it was written, and a pattern ending in three stars is not one the search reads as a globstar: it matched every path under the cwd, so a rule naming only the paths below the first directory dropped the files above it too.
matchesGit('rule ending in a run of more than two stars', {
	gitignore: '*/**/***\n',
	files: ['keep.js', 'a/keep.js', 'a/b/keep.js', 'a/b/c/keep.js', 'x/y/keep.js'],
});

matchesGit('rule ending in a run of four stars', {
	gitignore: 'a/**/****\n',
	files: ['app.js', 'a/keep.js', 'b/a/keep.js', 'b/a/deep/keep.js', 'b/app.js'],
});

// A run of stars is a globstar only where it is a whole segment of the rule. Beside a name it is that many wildcards, which is what one wildcard is, so `**a.b/` names a name ending in `a.b` the way `*a.b/` does. The pattern the rule was turned into for the search read the run as globstars instead, and `**a.b/` skipped every directory whose name begins with an `a`.
matchesGit('run of globstars beside a name', {
	gitignore: '**a.b/\n***a.c/\n',
	files: ['keep.js', 'a/keep.js', 'a/b/keep.js', 'a/b/c/keep.js', 'a/b/c/d/keep.js', 'a-b/keep.js', 'a b/keep.js', 'a.b/keep.js', 'a_b/keep.js'],
});

matchesGit('run of globstars inside a name', {
	gitignore: 'a**b\na/**c/d\n**/a**b\n',
	files: ['keep.js', 'a/keep.js', 'ab/keep.js', 'axb/keep.js', 'a/xc/d', 'a/yc/d', 'b/a/keep.js', 'a/axb'],
});

// A star a backslash escapes is a character of the name, and the run beside it is the wildcards it is. The reader took the escaped star for the start of the run, so `*\****` lost two wildcards and came out naming only the names that are a single character long.
matchesGit('run of stars beside an escaped star', {
	gitignore: '*\\**\n*\\***\n**\\**\n',
	files: ['keep.js', 'a*b', 'a**b', '*', 'x*', '*x', 'ab'],
});

matchesGit('rule of nothing but three stars', {
	gitignore: '***\n',
	files: ['keep.js', 'a/keep.js', 'a/b/keep.js'],
});

matchesGit('directory rule of nothing but three stars', {
	gitignore: '***/\n',
	files: ['keep.js', 'a/keep.js', 'a/b/keep.js'],
});

matchesGit('directory rule of nothing but six stars', {
	gitignore: '******/\n',
	files: ['keep.js', 'a/keep.js', 'a/b/keep.js'],
});

// A named class is read as the characters it stands for, and one inside a set that negates is read the same way, so `[![:alpha:]]` names a name of one character that is not a letter.
matchesGit('negated set holding a named class', {
	gitignore: '[![:alpha:]]\nq[![:digit:]]\n',
	files: ['a', '1', 'q', 'qa', 'q1', 'q-', 'qq', 'keep.js'],
});

matchesGit('named class for the space characters', {
	gitignore: '[[:blank:]]\nq[[:space:]]\n',
	files: [' ', 'q ', 'q\t', 'a', 'qa', 'keep.js'],
});

// A space and a tab are characters a name can hold, and a set that names one of them is read as that character: the matcher trims the whitespace a rule ends in, and a set that ends in one would have named a shorter name than the rule does.
matchesGit('set naming a space and a tab', {
	gitignore: '[a b]\nq[ ]\n[\\t]\n[!a b]\n',
	files: ['keep.js', 'a b', 'q ', 'q a', 'aq', 'qq/c.js'],
});

// A separator at either end of a rule is one the rule is cut at, and a backslash beside it escapes it into a character of the name, which no name holds: git matches no path with `a\/` or with `\/a`. The backslash was read as nothing on the way to the matcher, which read `a\/` as `a/` and then as the directory `a`, so every file below it went with it.
matchesGit('rule whose only separator is escaped', {
	gitignore: 'a\\/\n',
	files: ['keep.js', 'a/keep.js', 'a/b/keep.js', 'ab', 'a/x/y/keep.js'],
});

matchesGit('rule that opens with an escaped separator', {
	gitignore: '\\/a\n',
	files: ['keep.js', 'a/keep.js', 'a/b/keep.js', 'ab'],
});

matchesGit('directory rule that ends with an escaped separator', {
	gitignore: 'a\\/b\\/\n',
	files: ['keep.js', 'a/keep.js', 'a/b/keep.js', 'a/b/c/keep.js', 'a/bc/keep.js'],
});

// A backslash before a separator escapes it into a character no name holds. Between two names the escape says nothing and git reads `a\/b` as the path `a/b`, but beside a separator it asks for two of them in a row, which no path spells: `a\//b` and `**\//**` name nothing at all. The matcher read the backslash as nothing, so each arrived as a rule of ordinary separators naming a path it does not, and the files below that path were taken out of the results.
matchesGit('escaped separator beside a separator', {
	gitignore: String.raw`a\//b
**\//**
**/\//**/??
a\/b
a\
`,
	files: ['keep.js', 'a/keep.js', 'a/b/keep.js', 'a/b/c/keep.js', 'x/keep.js', 'ab/keep.js', String.raw`a\\keep.js`],
});

const escapedSeparatorRule = `${String.raw`a\//b`}\n${String.raw`**\//**`}\n`;

matchesGit('escaped separator beside a separator, from a nested gitignore', {
	gitignore: {'x/.gitignore': escapedSeparatorRule},
	files: ['keep.js', 'x/a/keep.js', 'x/a/b/keep.js', 'a/keep.js'],
});

// A run of an even number of backslashes is an escaped backslash, so the separator beside it is an ordinary one and the name before it may hold a backslash.
matchesGit('rule with a separator after an escaped backslash', {
	gitignore: 'a\\\\/b\n',
	files: ['keep.js', 'a/keep.js', 'a/b/keep.js', String.raw`a\/keep.js`, String.raw`a\/b`, 'a/b/c'],
});

// A run of three or more backslashes is an escaped backslash and then an escaped separator, but git decides what a run of stars is from the two characters right after it, and those are a backslash and a backslash here, so the run is the one wildcard it is, beside a name that ends in a backslash. A lookahead that paired the backslashes off anywhere ahead read the run as a globstar with an extra directory in it, and named the wrong paths, or kept a path git ignores.
matchesGit('rule with a separator after a run of three backslashes', {
	gitignore: '**\\\\\\/x\n',
	files: ['keep.js', 'x', 'b/x', String.raw`b\/x`, String.raw`a/b\/x`],
});

matchesGit('anchored rule with a separator after a run of three backslashes', {
	gitignore: 'a/**\\\\\\/x\n',
	files: ['keep.js', 'b/x', String.raw`b\/x`, String.raw`a/b\/x`],
});

for (const prefix of ['', 'a']) {
	matchesGit(`escaped star beside a wildcard and an escaped separator: ${prefix || 'no prefix'}`, {
		gitignore: `${prefix}${String.raw`\**\/x`}\n`,
		files: ['keep.js', `${prefix}*/x`, `${prefix}*/a/x`, 'abc/x'],
	});
}

// Between two names the escape says nothing, and git reads the rule as the path it spells out.
matchesGit('rule with an escaped separator between two names', {
	gitignore: 'a\\/b\\/\nc\\/d\n',
	files: ['keep.js', 'a/keep.js', 'a/b/keep.js', 'a/b/c/keep.js', 'c/keep.js', 'c/d/keep.js', 'cd'],
});

// A character in a bracket expression is a character of a name, and a name holds no separator, so a set that negates has to exclude one as well. A directory is asked about as a path with a separator added, and `b[!*]` is a set of every character but `*`, so it matched that separator and the rule went on to name the directory `b` and every file below it. Git names the two-character name.
matchesGit('negated character class beside a name', {
	gitignore: 'b[!*]\n',
	files: ['keep.js', 'b/keep.js', 'b/c/keep.js', 'bx/keep.js', 'bx/keep2.js', 'b/keep2.js', 'b*'],
});

matchesGit('negated character class spelling its negation with a caret', {
	gitignore: 'b[^a]\n',
	files: ['keep.js', 'b/keep.js', 'b/c/keep.js', 'bb/keep.js', 'ba/keep.js'],
});

// A `!` in a rule is a character of the name the rule names, and a rule that negates never becomes a pattern. The pattern one did become opened with the sign, which the search reads as the negation that re-includes what the rest names, so `/!*` pruned `keep.js` along with the names that really do begin with the sign, and the glob answered with neither. The anchor is what keeps the sign from opening the rule itself, and it is dropped again once the rule has been read.
matchesGit('rule naming paths that begin with a sign', {
	gitignore: '/!*\n',
	files: ['keep.js', 'a/keep.js', '!keep.js', '!x/keep.js', '!x/y/keep.js', 'q/!keep.js'],
});

matchesGit('directory rule naming a directory that begins with a sign', {
	gitignore: '/!x/\n/!a/*\n',
	files: ['keep.js', 'x/keep.js', '!x/keep.js', '!x/y/keep.js', '!a/keep.js', '!a/b/keep.js', 'q/!a/keep.js'],
});

// Two globstars in a row each stand for zero or more directories, so the rule still reaches no further than the one before it does.
matchesGit('directory rule ending in two globstars', {
	gitignore: 'a/**/**/\n',
	files: ['app.js', 'a/keep.js', 'a/deep/keep.js', 'a/deep/deeper/keep.js', 'b/a/deep/keep.js'],
});

// The leading `**/` says the directory may be named at any depth; the trailing one still says the files beside it are kept.
matchesGit('directory rule ending in a globstar behind a leading globstar', {
	gitignore: '**/a/**/\n',
	files: ['app.js', 'a/keep.js', 'a/deep/keep.js', 'b/a/keep.js', 'b/a/deep/keep.js'],
});

// The rule keeps the files directly in `a` whatever the negation says about them.
matchesGit('negation beside a directory rule ending in a globstar', {
	gitignore: 'a/**/\n!a/deep/keep.js\n',
	files: ['app.js', 'a/keep.js', 'a/drop.txt', 'a/deep/keep.js', 'a/deep/drop.txt', 'a/deep/deeper/keep.js'],
});

// A directory the rule names is a directory, so a file of that name is not excluded by it.
matchesGit('directory rule ending in a globstar beside a same-named file', {
	gitignore: 'foo/**/\n',
	files: ['app.js', 'foo/keep.js', 'foo/deep/keep.js', 'x/foo', 'x/keep.js'],
});

// A relative `core.excludesfile` is taken from the top of the working tree, not from the config file that declared it. The same name is written in both places, with a rule in each, so only git's own answer says which of the two is read.
test('a relative core.excludesfile is read from the working tree', async t => {
	const cwd = createRepository({gitignore: '', files: ['app.js', 'debug.log', 'src/app.js', 'src/error.log']});
	const {configDirectory, environment} = useGlobalGitignore(t, '*.log\n', {relative: true});
	fs.writeFileSync(path.join(cwd, 'excludes'), 'src/\n');
	// The rule that would apply if the value were read from beside the config file that declared it.
	fs.writeFileSync(path.join(configDirectory, 'excludes'), '*.log\n');

	const listed = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {cwd, encoding: 'utf8', env: environment});
	const expected = relevant(listed.split('\0').filter(Boolean));
	const options = {
		cwd, gitignore: true, globalGitignore: true, dot: true,
	};

	assert.deepStrictEqual(relevant(await globby('**/*', options)), expected, 'globby() differs from `git ls-files`');
	assert.deepStrictEqual(relevant(globbySync('**/*', options)), expected, 'globbySync() differs from `git ls-files`');
	assert.deepStrictEqual(relevant(await globbyStream('**/*', options).toArray()), expected, 'globbyStream() differs from `git ls-files`');
});

// The global ignore file is read the same way as the repository's own, so a rule in it means what the same rule in a `.gitignore` means.
test('a global rule ending in a globstar and a separator keeps the files beside the directories it names', async t => {
	const cwd = createRepository({
		gitignore: '',
		files: ['app.js', 'a/keep.js', 'a/drop.js', 'a/deep/keep.js', 'ab/keep.js', 'ab/deep/keep.js', 'b/keep.js'],
	});
	const {environment} = useGlobalGitignore(t, 'a*/**/\n');

	const listed = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {cwd, encoding: 'utf8', env: environment});
	const expected = relevant(listed.split('\0').filter(Boolean));
	const options = {
		cwd, gitignore: true, globalGitignore: true, dot: true,
	};

	assert.deepStrictEqual(relevant(await globby('**/*', options)), expected, 'globby() differs from `git ls-files`');
	assert.deepStrictEqual(relevant(globbySync('**/*', options)), expected, 'globbySync() differs from `git ls-files`');
	assert.deepStrictEqual(relevant(await globbyStream('**/*', options).toArray()), expected, 'globbyStream() differs from `git ls-files`');
});

// Git reads a named class inside a bracket expression as the characters it stands for. The matcher read it as an ordinary set of characters and a closing bracket, so `[[:alpha:]]` named one character out of `[ : a l p h` followed by a `]`, and every file in a directory of a single letter went missing.
matchesGit('named character class for letters', {
	gitignore: '[[:alpha:]]\n',
	files: ['app.js', 'a/x.js', 'b/x.js', 'z/x.js', '1/x.js', '9/x.js', '_/x.js', 'a b/x.js', 'keep'],
});

matchesGit('named character class for digits', {
	gitignore: '[[:digit:]]\n',
	files: ['app.js', 'a/x.js', '1/x.js', '9/x.js', '_/x.js', 'app1/x.js'],
});

matchesGit('named character class for letters and digits', {
	gitignore: '[[:alnum:]]\n',
	files: ['app.js', 'a/x.js', 'z/x.js', '1/x.js', '_/x.js', 'a b/x.js'],
});

matchesGit('named character class for hexadecimal digits', {
	gitignore: '[[:xdigit:]]\n',
	files: ['app.js', 'a/x.js', 'b/x.js', 'z/x.js', '1/x.js', '_/x.js'],
});

matchesGit('named character class beside other characters in one expression', {
	gitignore: '[[:digit:]ab]\n',
	files: ['app.js', 'a/x.js', 'b/x.js', 'z/x.js', '1/x.js', '_/x.js'],
});

matchesGit('negated named character class', {
	gitignore: '[![:digit:]]\n',
	files: ['app.js', 'a/x.js', 'z/x.js', '1/x.js', '_/x.js', 'a b/x.js'],
});

matchesGit('named character class in a directory of its own', {
	gitignore: '[[:alpha:]]/\n',
	files: ['app.js', 'a/x.js', 'z/x.js', '1/x.js', '1/a'],
});

matchesGit('named character class below a directory', {
	gitignore: 'a/[[:alpha:]]\n',
	files: ['app.js', 'a/b/x.js', 'a/z/x.js', 'a/1/x.js', 'a/b/c/x.js', 'b/a/x.js'],
});

// A class that stands for one character is asked of files whose whole name is that one character, since a rule naming one character says nothing about a longer name. The names are written by code point, because the characters themselves are not writable in source.
const namedByCodePoint = (codePoints, extra = []) => [
	...codePoints.map(codePoint => String.fromCodePoint(codePoint)),
	...extra,
];

matchesGit('named character class for spaces and tabs', {
	gitignore: '[[:blank:]]\n',
	files: namedByCodePoint([0x20, 0x09], ['app.js', 'a', '1', '_', 'keep.js']),
});

matchesGit('named character class for whitespace', {
	gitignore: '[[:space:]]\n',
	// A line break and a carriage return are whitespace git names, but no name the file system holds them as comes back from the search, so they are left out rather than answered for wrongly.
	files: namedByCodePoint([0x20, 0x09, 0x0B, 0x0C], ['app.js', 'a', '1', '_', 'keep.js']),
});

matchesGit('named character class for control characters', {
	gitignore: '[[:cntrl:]]\n',
	files: namedByCodePoint(
		[...Array.from({length: 0x1F}, (_, codePoint) => codePoint + 1), 0x7F],
		['app.js', 'a', '1', '_', 'keep.js'],
	),
});

matchesGit('named character class for printable characters', {
	gitignore: '[[:print:]]\n',
	files: namedByCodePoint([0x20, 0x21, 0x7E, 0x7F, 0x01], ['app.js', 'keep.js', 'a/keep.js']),
});

matchesGit('named character class for visible characters', {
	gitignore: '[[:graph:]]\n',
	files: namedByCodePoint([0x21, 0x7E, 0x20, 0x01], ['app.js', 'keep.js', 'a/keep.js']),
});

matchesGit('named character class for punctuation', {
	gitignore: '[[:punct:]]\n',
	files: namedByCodePoint([0x21, 0x28, 0x3A, 0x40, 0x5B, 0x60, 0x7B, 0x7E, 0x20, 0x30], ['app.js', 'pre.post', 'keep.js', 'a/keep.js']),
});

matchesGit('named character class for punctuation, which a separator is not', {
	gitignore: '[[:punct:]]/a\n',
	files: ['app.js', '!a', 'sub/!a', 'sub/a', 'sub/keep.js', 'a'],
});

matchesGit('two named classes in one expression', {
	gitignore: '[[:upper:][:punct:]]\n',
	files: namedByCodePoint([0x61, 0x31, 0x21, 0x28, 0x20], ['app.js', 'pre.post', 'keep.js']),
});

matchesGit('a named class for a character the expression cannot spell', {
	gitignore: '[![:blank:]]\n',
	files: namedByCodePoint([0x20, 0x09, 0x61], ['app.js', 'keep.js']),
});

// A class git does not read names no character at all, so a rule holding one names nothing. The matcher used to read it as the letters of the name of the class followed by a closing bracket.
matchesGit('a named class git does not read', {
	gitignore: 'pre[[:ascii:]]post\n',
	files: namedByCodePoint([0x61, 0x30, 0x21, 0x5B], ['app.js', 'prepost', 'sub/prepost']),
});

matchesGit('a named class git does not read, negated', {
	gitignore: '[![:ascii:]]\n',
	files: namedByCodePoint([0x61, 0x30, 0x20], ['app.js', 'keep.js']),
});

// Git opens an ignore file without following a symbolic link, so a rule in one it refuses to read must decide nothing here either.
test('gitignore reached through a symlink is not read', async () => {
	const cwd = createRepository({gitignore: 'unused-rule\n', files: ['a.js', 'a.log']});
	fs.writeFileSync(path.join(cwd, 'rules'), '*.log\n');
	fs.rmSync(path.join(cwd, '.gitignore'));
	fs.symlinkSync('rules', path.join(cwd, '.gitignore'));

	const expected = relevant(gitLsFiles(cwd));
	assert.deepStrictEqual(relevant(await globby('**/*', {cwd, gitignore: true, dot: true})), expected);
});

// Git cannot read either of these, so the rules in them decide nothing either.
test('gitignore that is a broken symlink', async () => {
	const cwd = createRepository({gitignore: 'unused\n', files: ['a.js', 'a.log']});
	fs.rmSync(path.join(cwd, '.gitignore'));
	fs.symlinkSync('does-not-exist', path.join(cwd, '.gitignore'));

	const expected = relevant(gitLsFiles(cwd));
	assert.deepStrictEqual(relevant(await globby('**/*', {cwd, gitignore: true, dot: true})), expected);
});

test('gitignore that is a directory', async () => {
	const cwd = createRepository({gitignore: 'unused\n', files: ['a.js', 'a.log']});
	fs.rmSync(path.join(cwd, '.gitignore'));
	fs.mkdirSync(path.join(cwd, '.gitignore'));

	const expected = relevant(gitLsFiles(cwd));
	assert.deepStrictEqual(relevant(await globby('**/*', {cwd, gitignore: true, dot: true})), expected);
});

// Running from a directory the ignore files above exclude still has to apply those rules, which are anchored at the repository root rather than at the cwd.
test('cwd inside an ignored directory', async () => {
	const cwd = createRepository({
		gitignore: 'src/\n!keep.log\n',
		files: ['a.js', 'keep.log', 'src/b.js', 'src/keep.log', 'src/deep/c.js', 'other/d.js'],
	});
	const child = path.join(cwd, 'src');

	assert.deepStrictEqual(relevant(await globby('**/*', {cwd: child, gitignore: true, dot: true})), relevant(gitLsFiles(child)));
});

// A rule that names no trailing slash is skipped as the path itself, which fast-glob matches against a file as well as a directory, so both forms have to be ignored. A negation that re-includes the file leaves the directory form ignored, which is not enough to hide the file.
matchesGit('rule re-included as a file beside a directory rule', {
	gitignore: 'a.b\n!a.b\n**/\n',
	files: ['a.b', 'a.js', 'a/c.js'],
});

matchesGit('rule re-included as a file beside a catch-all rule', {
	gitignore: 'a.b\n!a.b\n*\n',
	files: ['a.b', 'a.js', 'a/c.js'],
});

// A negation is spelled with its own sign, so the rest of the line is the pattern it re-includes.
matchesGit('negation whose pattern is a sign or a hash', {
	gitignore: '!!\n!#\n!a!\n',
	files: ['app.js', '!', '#', 'a!', 'a'],
});

matchesGit('rule with a sign or a hash inside it', {
	gitignore: 'a!\n!a\n',
	files: ['app.js', 'a!', 'a', '!a'],
});

matchesGit('rule naming a backslash or a space', {
	gitignore: '\\\n\\ \n',
	files: ['app.js', '\\', ' ', 'a b'],
});

// On POSIX a backslash is an ordinary character in a name, so a name ending in one is a file, and a rule that only matches directories says nothing about it.
matchesGit('file name ending in a backslash beside a directory rule', {
	gitignore: '**/\n',
	files: ['a.js', 'weird\\', 'keep.js', 'build'],
});

matchesGit('file name ending in a backslash beside an anchored directory rule', {
	gitignore: 'build/\n',
	files: ['weird\\', 'build/x.js', 'a.js'],
});

// Git reads the ignore files of the directory it really is in, so reaching a repository through a symbolic link still applies the rules above it.
test('cwd reached through a symlink', async () => {
	const repository = createRepository({
		gitignore: '*.log\n!keep.log\nlocal.js\n',
		files: ['a.js', 'src/b.js', 'src/local.js', 'src/deep/c.log', 'keep.log'],
	});
	const throughLink = path.join(temporaryDirectory(), 'link-to-src');
	fs.symlinkSync(path.join(repository, 'src'), throughLink, 'dir');

	const expected = relevant(gitLsFiles(throughLink));
	assert.deepStrictEqual(relevant(await globby('**/*', {cwd: throughLink, gitignore: true, dot: true})), expected);
});

// A rule the matcher cannot turn into a regular expression used to throw part way through the glob. Git ignores such a rule, which is what dropping it amounts to.
matchesGit('rule the matcher cannot compile', {
	gitignore: ':\\\\(\n',
	files: ['a', 'a.js', '.a', 'b', 'a[', 'b]'],
});

matchesGit('rule the matcher cannot compile beside a rule that works', {
	gitignore: '*.log\n:\\\\(\n!keep.log\n',
	files: ['a.log', 'keep.log', 'a.js', 'b'],
});

// A rule whose last character is a single backslash names nothing, which the matcher already agrees with, so this pins that down rather than reading the backslash as part of a name.
matchesGit('rule ending in a single backslash', {
	gitignore: 'name\\\n',
	files: ['name\\', 'name', 'names', 'a b'],
});

matchesGit('rule ending in two backslashes', {
	gitignore: 'name\\\\\n',
	files: ['name\\', 'name', 'names'],
});

// A rule of nothing but backslashes names a file whose name is half as many backslashes again. The prune built from it escaped none of them, so the pattern for one such name was also the pattern for the next one down: the rule for two backslashes excluded the file of one, and a run of six left the matcher in a loop that never returned.
matchesGit('rule of nothing but backslashes', {
	gitignore: '\\\\\\\\\n',
	files: ['keep.js', '\\', '\\\\', '\\\\\\'],
});

matchesGit('rule of six backslashes', {
	gitignore: '\\\\\\\\\\\\\n',
	files: ['keep.js', '\\', '\\\\', '\\\\\\'],
});

// A negated `**/` re-includes every directory below the .gitignore, which is what the positive form excludes, so the two cancel out.
matchesGit('negated bare globstar directory rule in a nested gitignore', {
	gitignore: {
		'.gitignore': 'src/\n',
		'src/.gitignore': '!**/\n',
	},
	files: ['app.js', 'src/a.js', 'src/deep/b.js'],
});

matchesGit('negated bare globstar directory rule against an anchored rule', {
	gitignore: {
		'.gitignore': '/src/deep/\n',
		'src/.gitignore': '!**/\n',
	},
	files: ['app.js', 'src/a.js', 'src/deep/b.js', 'src/deep/x/c.js'],
});

matchesGit('negated bare globstar directory rule with nothing excluded', {
	gitignore: {
		'.gitignore': '*.log\n',
		'src/.gitignore': '!**/\n',
	},
	files: ['app.js', 'a.log', 'src/a.js', 'src/a.log', 'src/deep/b.log'],
});

matchesGit('negated one-level directory rule in a nested gitignore', {
	gitignore: {
		'.gitignore': 'src/\n',
		'src/.gitignore': '!/*/\n',
	},
	files: ['app.js', 'src/a.js', 'src/deep/b.js'],
});

// Spelling a character out as a class must not close a bracket expression the rule never closed, or the rule starts matching a name it never named.
matchesGit('unclosed bracket beside an escaped asterisk', {
	gitignore: '[a\\*\n',
	files: ['a', 'b', 'a*', 'c*d'],
});

matchesGit('unclosed bracket beside a tab', {
	gitignore: '[a\t\n',
	files: ['a', 'a\t', 'ab'],
});

matchesGit('unclosed bracket in the middle of a rule', {
	gitignore: 'x[a\\*y\n',
	files: ['xa', 'xay', 'xay*'],
});

// A rule that ends in an odd number of backslashes escapes nothing, so it names no path at all.
matchesGit('rule ending in three backslashes', {
	gitignore: 'name\\\\\\\n',
	files: ['name', 'name\\', 'name\\\\', 'other'],
});

matchesGit('bare globstar directory rule with a nested negation', {
	gitignore: '**/\n!keep.js\n',
	files: ['app.js', 'keep.js', 'a/keep.js', 'a/b.js'],
});

// A byte order mark belongs to the file, so only the first line loses it. On a later line it is part of the pattern, which then names a file that starts with the mark.
matchesGit('byte order mark on a later line', {
	gitignore: '\u{FEFF}first\nsecond\n\u{FEFF}third\n',
	files: ['first', 'second', 'third', '\u{FEFF}third'],
});

matchesGit('byte order mark after a negation sign', {
	gitignore: '*\u{FEFF}name\n!\u{FEFF}name\n',
	files: ['name', '\u{FEFF}name', 'other'],
});

// Git strips trailing spaces from a rule and nothing else, so a rule ending in a tab names a file that ends in a tab.
matchesGit('rule ending in a tab', {
	gitignore: 'tab\t\n',
	files: ['tab\t', 'tab', 'tab ', 'other'],
});

matchesGit('rule ending in a space then a tab', {
	gitignore: 'name \t\n',
	files: ['name \t', 'name', 'name '],
});

matchesGit('rule ending in a non-breaking space', {
	gitignore: 'name\u{A0}\n',
	files: ['name\u{A0}', 'name'],
});

matchesGit('bare globstar directory rule in a nested gitignore', {
	gitignore: {
		'.gitignore': '*.log\n',
		'src/.gitignore': '**/\n',
	},
	files: ['app.js', 'app.log', 'src/a.js', 'src/b.log', 'src/deep/b.js', 'src/deep/deeper/c.js'],
});

matchesGit('bare globstar directory rule in a deeply nested gitignore', {
	gitignore: {
		'.gitignore': '*.log\n',
		'src/.gitignore': '*.txt\n',
		'src/deep/.gitignore': '**/\n',
	},
	files: ['app.js', 'src/a.js', 'src/b.txt', 'src/deep/c.js', 'src/deep/d.txt', 'src/deep/deeper/e.js'],
});

// A line that is nothing but a negation sign names no pattern, so it changes nothing. Handed to the matcher as a rule it would instead re-include everything around it.
matchesGit('bare negation sign is not a rule', {
	gitignore: 'dist/\n!\n',
	files: ['app.js', 'dist/a.js', 'dist/deep/b.js'],
});

matchesGit('bare negation sign between two rules', {
	gitignore: '*.log\n!\nbuild/\n!\n!keep.log\n',
	files: ['app.js', 'a.log', 'keep.log', 'build/x.js'],
});

matchesGit('bare negation sign in a nested gitignore', {
	gitignore: {
		'.gitignore': '*.log\n',
		'src/.gitignore': '!',
	},
	files: ['app.js', 'a.log', 'src/a.log', 'src/b.log'],
});

// An escaped sign is an ordinary character, so the line still names the file it spells out.
matchesGit('escaped negation sign is a rule', {
	gitignore: '\\!\n',
	files: ['app.js', '!', 'a!'],
});

// A backslash makes the next character literal, so a rule that ends in `\*` names one file and nothing else.
matchesGit('rule ending in an escaped asterisk', {
	gitignore: 'a\\*\n',
	files: ['app.js', 'a*', 'ab', 'keep/a*', 'keep/ab'],
});

matchesGit('rule that is only an escaped asterisk', {
	gitignore: '\\*\n',
	files: ['app.js', '*', 'keep', 'deep/*', 'deep/x'],
});

matchesGit('escaped asterisk inside a rule', {
	gitignore: 'a\\*b\n',
	files: ['app.js', 'a*b', 'axb', 'deep/a*b'],
});

// On POSIX a backslash is an ordinary character in a file name, so `a\b.js` is one file beside a directory called `a`, not a path into it.
matchesGit('file name containing a backslash', {
	gitignore: 'a/\n',
	files: ['a/b.js', String.raw`a\b.js`, 'keep.js', String.raw`deep/a\b.js`, 'a/deep/c.js'],
});

matchesGit('file name containing a backslash beside a matching rule', {
	gitignore: '*a\n',
	files: [String.raw`a\b.js`, 'ab.js', 'ba.js', String.raw`deep/a\b.js`],
});

// `!/**` un-ignores everything below the .gitignore, including the paths an earlier rule ignored by name.
matchesGit('negated everything rule after a rule that ignores by name', {
	gitignore: 'build/**\n!/**\n',
	files: ['app.js', 'build/a.js', 'build/sub/b.js'],
});

// A `!` in front of a rule negates it and is no part of any segment, so the run of stars beside it is still a whole segment. The reader took the sign for a name the run stood in, so `!**/a*` came out naming `*/a*` and re-included nothing at all, leaving the whole of `**` ignored.
matchesGit('negated rule opening with a globstar', {
	gitignore: '**\n!**/a*\n!ab\n',
	files: ['keep.js', 'a1', 'ab', 'a/b.js', 'b/1.js', 'a/b/c.js', 'q/a1'],
});

matchesGit('negated rule opening with a globstar and a set', {
	gitignore: '**\n!**/[!*]*\n',
	files: ['keep.js', 'a1', 'ab', 'a/b.js', 'b/1.js', '*b', 'a/*b'],
});

matchesGit('negated everything rule in a nested gitignore', {
	gitignore: {
		'.gitignore': '*.log\n',
		'src/.gitignore': '!/**\n',
	},
	files: ['app.js', 'a.log', 'src/a.log', 'src/deep/b.log'],
});

// A rule with an empty path segment names a path that cannot exist, so git matches nothing with it.
matchesGit('rule with an empty path segment', {
	gitignore: 'a//b\n',
	files: ['a/b', 'a/keep', 'x/y'],
});

matchesGit('rule with an empty path segment beside a directory rule', {
	gitignore: '**/a/**/b/\na//b\n',
	files: ['a/b', 'bar/b', 'a/keep'],
});

matchesGit('nested gitignore ignores a directory', {
	gitignore: {
		'.gitignore': '*.log\n',
		'src/.gitignore': 'generated/\n!important.log\n',
	},
	files: ['app.log', 'src/app.js', 'src/important.log', 'src/generated/a.js', 'src/generated/deep/b.js'],
});

matchesGit('nested gitignore re-includes a file ignored by the root', {
	gitignore: {
		'.gitignore': '*.log\n',
		'src/.gitignore': '!keep.log\n',
	},
	files: ['root.log', 'src/keep.log', 'src/other.log', 'src/app.js'],
});

// Git gives the pattern in the ignore file closest to a path precedence over the ones above it. The files are found by a search that runs concurrently, so that order has to be established rather than inherited from whatever the search happened to return first.
matchesGit('a rule from a nested gitignore beats a negation from a shallower one', {
	gitignore: {
		'a-b/.gitignore': '!*.txt\n',
		'a-b/.config/.gitignore': '**\n',
	},
	files: ['a-b/.config/x.txt', 'a-b/other.txt'],
});

// A rule of nothing but globstars names every directory below the ignore file, and the directory that holds the ignore file is not one of them. The pattern built from the globstars reached it as well, so the directory went missing from a search that asked for directories.
test('a globstar-only rule leaves the directory holding its gitignore', async () => {
	const cwd = createRepository({
		gitignore: {'sub/.gitignore': '**\n'},
		files: ['top.js', 'sub/keep.js', 'sub/deep/y.js'],
	});

	const options = {
		cwd,
		gitignore: true,
		dot: true,
		onlyDirectories: true,
	};
	// The repository's own directory is not part of the answer, and a glob does not hide it.
	const inTheProject = files => relevant(files).filter(file => file !== '.git');

	assert.deepStrictEqual(inTheProject(await globby('**', options)), ['sub']);
	assert.deepStrictEqual(inTheProject(globbySync('**', options)), ['sub']);
});

// A character above the basic plane is two code units, and the matcher builds its regular expression without the unicode flag, where an escape is four hex digits. One escape for the code point left the last of the hex digits inside the class, which then named a different file.
matchesGit('escaped character outside the basic plane', {
	gitignore: 'a\\😀\n',
	files: ['a😀', 'a0', 'au', 'plain'],
});

// A separator is syntax and not a name character, so it stays what it is. Spelling it out took away the only thing that tells the matcher a rule is anchored, and the rule then matched at every depth.
matchesGit('escaped separator in a rule', {
	gitignore: 'a\\/b\n',
	files: ['a/b', 'ab', 'd/a/b'],
});

matchesGit('dotfiles and negation', {
	gitignore: '.*\n!.env.example\n',
	files: ['.env', '.env.example', 'app.js'],
});

matchesGit('everything ignored except one file', {
	gitignore: '*\n!keep.js\n',
	files: ['keep.js', 'drop.js', 'sub/deep.js'],
});

matchesGit('deeply nested ignored directory', {
	gitignore: 'vendor/\n',
	files: ['app.js', 'vendor/a/b/c/d/e.js', 'vendor/x.js'],
});

matchesGit('ignored directory sharing a name with a kept one', {
	gitignore: '/cache/\n',
	files: ['cache/a.js', 'src/cache/b.js', 'app.js'],
});

// Running from a subdirectory of the repository (e.g. a monorepo package). The rules come from the .gitignore above the cwd, and must still be understood relative to it.
const createMonorepo = () => {
	const root = createRepository({
		gitignore: 'node_modules/\n*.log\n!keep.log\n',
		files: ['packages/app/src/index.js', 'packages/app/keep.log', 'packages/app/drop.log'],
	});
	const cwd = path.join(root, 'packages', 'app');
	writeFile(cwd, 'node_modules/react/index.js', '');
	writeFile(cwd, 'node_modules/react/lib/deep.js', '');
	return cwd;
};

test('matches `git ls-files` from a subdirectory of the repository', async () => {
	const cwd = createMonorepo();
	const expected = relevant(gitLsFiles(cwd)).map(file => path.posix.normalize(file));
	const options = {cwd, gitignore: true, dot: true};

	assert.deepStrictEqual(relevant(await globby('**/*', options)), expected);
	assert.deepStrictEqual(relevant(globbySync('**/*', options)), expected);
	assert.deepStrictEqual(relevant(await globbyStream('**/*', options).toArray()), expected);
	assert.ok(expected.includes('keep.log'), 'the negated file must survive');
	assert.ok(expected.every(file => !file.startsWith('node_modules/')), 'git ignores node_modules');
});

// Matching git is necessary but not sufficient: the deep contents of an ignored directory must never be read. Finding the ignore files must not itself walk the directories they exclude, or a large ignored directory (a mounted share) is enumerated on every call.
//
// A rule that ends in `/` names a directory, so the prune can only name what is inside it: a pattern that also matched the directory itself would drop a file of the same name elsewhere. The first level below the directory is therefore read, but nothing deeper.

const countReadsInside = ignoredDirectory => {
	const readDirectories = [];
	const record = directory => {
		readDirectories.push(path.resolve(String(directory)));
	};

	const instrumentedFs = {
		...fs,
		readdir(...arguments_) {
			record(arguments_[0]);
			// eslint-disable-next-line n/prefer-promises/fs -- fast-glob uses the callback API, which is what needs instrumenting.
			return fs.readdir(...arguments_);
		},
		readdirSync(...arguments_) {
			record(arguments_[0]);
			return fs.readdirSync(...arguments_);
		},
	};

	const prefix = ignoredDirectory + path.sep;
	return {
		fs: instrumentedFs,
		readInside: () => readDirectories.some(directory => directory === ignoredDirectory || directory.startsWith(prefix)),
	};
};

test('an ignored directory is never read from a subdirectory of the repository', async () => {
	const cwd = createMonorepo();
	const {fs: instrumentedFs, readInside} = countReadsInside(path.join(cwd, 'node_modules', 'react', 'lib'));

	const files = await globby('**/*', {
		cwd,
		gitignore: true,
		dot: true,
		fs: instrumentedFs,
	});

	assert.deepStrictEqual(relevant(files), relevant(gitLsFiles(cwd)));
	assert.ok(!readInside(), 'globby read the deep contents of an ignored directory');
});

test('an ignored directory is never read', async () => {
	const cwd = createRepository({
		// A negation is present, which is the case that previously disabled all pruning.
		gitignore: 'mount/\n*.log\n!keep.log\n',
		files: ['app.js', 'keep.log', 'mount/a.js', 'mount/deep/b.js', 'mount/deep/deeper/c.js'],
	});

	const {fs: instrumentedFs, readInside} = countReadsInside(path.join(cwd, 'mount', 'deep', 'deeper'));

	const files = await globby('**/*', {
		cwd,
		gitignore: true,
		dot: true,
		fs: instrumentedFs,
	});

	assert.deepStrictEqual(relevant(files), relevant(gitLsFiles(cwd)));
	assert.ok(!readInside(), 'globby read the deep contents of an ignored directory');
});

// The sync path prunes independently of the async one, so the no-read invariant needs its own check.
test('an ignored directory is never read (sync)', () => {
	const cwd = createRepository({
		gitignore: 'mount/\n*.log\n!keep.log\n',
		files: ['app.js', 'keep.log', 'mount/a.js', 'mount/deep/b.js', 'mount/deep/deeper/c.js'],
	});

	const {fs: instrumentedFs, readInside} = countReadsInside(path.join(cwd, 'mount', 'deep', 'deeper'));

	const files = globbySync('**/*', {
		cwd,
		gitignore: true,
		dot: true,
		fs: instrumentedFs,
	});

	assert.deepStrictEqual(relevant(files), relevant(gitLsFiles(cwd)));
	assert.ok(!readInside(), 'globbySync read the deep contents of an ignored directory');
});

test('a directory ignored by an explicit `**/` prefix is never read', async () => {
	const cwd = createRepository({
		// `**/mount/` is gitignore's explicit "at any depth" spelling of `mount/`, and the unrelated negation must not stop it from being pruned during traversal.
		gitignore: '**/mount/\n*.log\n!keep.log\n',
		files: ['app.js', 'keep.log', 'mount/a.js', 'mount/deep/b.js', 'mount/deep/deeper/c.js'],
	});

	const {fs: instrumentedFs, readInside} = countReadsInside(path.join(cwd, 'mount', 'deep', 'deeper'));

	const files = await globby('**/*', {
		cwd,
		gitignore: true,
		dot: true,
		fs: instrumentedFs,
	});

	assert.deepStrictEqual(relevant(files), relevant(gitLsFiles(cwd)));
	assert.ok(!readInside(), 'globby read the deep contents of an ignored directory');
});

matchesGit('negation re-includes a deeper directory of the same name', {
	gitignore: 'mount/\n!sub/mount/\n',
	files: ['app.js', 'mount/a.js', 'sub/mount/b.js'],
});

// A glob on either side must still be compared, not assumed safe.

matchesGit('glob directory pattern with an unrelated negation', {
	gitignore: '*cache/\n!keep.log\n',
	files: ['app.js', 'keep.log', 'bigcache/a.js', 'bigcache/deep/b.js'],
});

matchesGit('glob directory pattern negated by name', {
	gitignore: '*cache/\n!bigcache/\n',
	files: ['app.js', 'bigcache/a.js', 'othercache/b.js'],
});

matchesGit('literal directory with an unrelated glob negation', {
	gitignore: 'node_modules/\n!*.keep\n',
	files: ['app.js', 'x.keep', 'node_modules/react/index.js'],
});

matchesGit('literal directory negated by a glob that names it', {
	gitignore: 'mount/\n!mo*/\n',
	files: ['app.js', 'mount/a.js'],
});

matchesGit('glob file pattern negated by name', {
	gitignore: '*.log\n!keep.log\n',
	files: ['app.js', 'keep.log', 'drop.log', 'sub/keep.log', 'sub/drop.log'],
});

matchesGit('glob directory pattern negated by another glob', {
	gitignore: '*cache/\n!big*/\n',
	files: ['app.js', 'bigcache/a.js', 'othercache/b.js'],
});

// The pruned search for ignore files must notice when a later negation re-includes a directory it skipped, since the ignore files inside that directory were never discovered.

matchesGit('nested gitignore inside a re-included directory', {
	gitignore: {
		'.gitignore': 'mount/\n',
		'sub/.gitignore': '!mount/\n',
		'sub/mount/.gitignore': 'secret/\n',
	},
	files: ['app.js', 'sub/mount/ok.js', 'sub/mount/secret/x.js'],
});

matchesGit('negation inside a re-included directory', {
	gitignore: {
		'.gitignore': 'mount/\n*.log\n',
		'sub/.gitignore': '!mount/\n',
		'sub/mount/.gitignore': '!keep.log\n',
	},
	files: ['app.js', 'sub/mount/keep.log', 'sub/mount/other.log'],
});

matchesGit('anchored directory re-included by a deeper negation', {
	gitignore: {
		'.gitignore': 'sub/build/\n*.log\n',
		'sub/.gitignore': '!build/\n',
		'sub/build/.gitignore': '!keep.log\n',
	},
	files: ['app.js', 'sub/build/keep.log', 'sub/build/out.log'],
});

// A re-included directory can itself ignore a directory that a still-deeper file re-includes. The unpruned rescan runs only once, so this confirms a single pass discovers every level.
matchesGit('multi-level re-include chain resolved by one unpruned pass', {
	gitignore: {
		'.gitignore': 'level1/\n',
		'sub/.gitignore': '!level1/\n',
		'sub/level1/.gitignore': 'level2/\n',
		'sub/level1/sub2/.gitignore': '!level2/\n',
	},
	files: ['app.js', 'sub/level1/ok.js', 'sub/level1/level2/secret.js', 'sub/level1/sub2/level2/keep.js'],
});

// Trailing whitespace is stripped unless backslash-escaped, both in rules and in the negations that decide whether a directory may be skipped.

matchesGit('rule with trailing whitespace', {
	gitignore: 'build \n',
	files: ['app.js', 'build/out.js'],
});

matchesGit('negation with trailing whitespace', {
	gitignore: 'keep/\n!keep \n',
	files: ['app.js', 'keep/a.js'],
});

// A backslash-escaped trailing space is kept, so the rule names a file that literally ends in a space.
matchesGit('rule with a backslash-escaped trailing space', {
	gitignore: 'keep\\ \n',
	files: ['app.js', 'keep ', 'keepX'],
});

// A leading `\!` is an escaped literal, so the rule ignores a directory named `!secret` rather than acting as a negation. The directory is still pruned safely.
matchesGit('backslash-escaped leading ! is a literal rule, not a negation', {
	gitignore: '\\!secret/\n',
	files: ['app.js', '!secret/data.js', 'safe/keep.js'],
});

// In gitignore `\x` is the literal character x, so `a\?b` names the file `a?b`. The matcher reads the escaped question mark as a wildcard it has no use for, which left the rule matching nothing.
matchesGit('escaped question mark in a rule', {
	gitignore: 'a\\?b\n',
	files: ['a?b/c.txt', 'axb/c.txt'],
});

// A `?` is one byte in git, and a name of one byte is a name of one ASCII character. The matcher read it as one character, which is one code unit however many bytes it takes to write down, so `?.js` went on to name `é.js` where git names `a.js` and nothing else. The pattern the rule was turned into for the search had the same reading, and skipped the directory `é` whole.
matchesGit('question mark beside a name with an accented letter in it', {
	gitignore: '?.js\na?\n?a\n',
	files: ['keep.js', 'a.js', 'ab.js', 'é.js', 'ü.js', '日.js', 'aé.js', 'aé', 'a', 'ab'],
});

// Beside a star, the star takes the other bytes of a character outside ASCII, so a `?` or a set that negates ASCII characters names the whole character: `?*` names `é` in git, and `/[!.]*` names the directory `été`.
for (const [rule, files] of [
	['?*\n!.gitignore\n', ['é', 'a', 'é.js']],
	['.?*\n!.gitignore\n', ['.é', '.a', 'keep']],
	['x*?\n', ['xé', 'xa', 'x', 'keep']],
	['*[!~]\n!.gitignore\n', ['é', 'a~', 'é~']],
	['[!b]*\n!.gitignore\n', ['é', 'éa', 'b', 'bé']],
	['/[!.]*\n!.gitignore\n', ['été/x', 'a/x', '.hidden/x']],
	// A set that names a byte outside ASCII, through a range that ends there, does not name every such character.
	['[!a-é]*\n!.gitignore\n', ['é', 'ü', 'éa', 'zz']],
]) {
	matchesGit(`a question mark or a negated set beside a star names a character outside ASCII: ${JSON.stringify(rule)}`, {gitignore: rule, files});
}

matchesGit('wildcards and bracket expressions count UTF-8 bytes', {
	gitignore: '??.js\n[é]*.css\n',
	files: ['a.js', 'ab.js', 'é.js', '日.js', '😀.js', 'é.css', 'z.css'],
});

test('Git ignore case folding applies only to ASCII', async () => {
	const cwd = createRepository({
		gitignore: 'é*.txt\na*.log\n',
		files: ['é-first.txt', 'É-second.txt', 'A-first.log', 'keep.log'],
	});
	git(['config', 'core.ignoreCase', 'true'], cwd);

	const results = await runGlobby('**/*', {cwd, gitignore: true});
	assert.deepStrictEqual(relevant(results), relevant(gitLsFiles(cwd)));
});

// A trailing globstar names the directories at every depth below the name before it, so a negation of it re-includes every one of them, and an exclusion of it reaches a file however deep.
matchesGit('allow-list of directories below a trailing globstar', {
	gitignore: '/assets/**\n!/assets/**/\n!/assets/**/*.css\n',
	files: ['assets/a.css', 'assets/a.js', 'assets/x/b.css', 'assets/x/y/c.css', 'assets/x/y/z/d.css', 'assets/x/y/z/e.js'],
});

// The same for a rule of nothing but a globstar in a nested ignore file, which names the directories below it at every depth.
for (const rules of ['**/\n!a/\n', '/**/\n!**/a\n']) {
	matchesGit(`globstar of every directory in a nested ignore file beside a negation: ${JSON.stringify(rules)}`, {
		gitignore: {'src/.gitignore': rules},
		files: ['keep.js', 'src/a/y.txt', 'src/a/build/q.txt', 'src/b/z.txt'],
	});
}

matchesGit('trailing globstar beside a negation of one directory', {
	gitignore: 'b/**/\n!b/x/\n',
	files: ['b/keep.js', 'b/x/keep.js', 'b/x/h/x.log', 'b/y/z.log'],
});

matchesGit('question mark naming a directory with an accented letter in it', {
	gitignore: '?/\n?b/\n',
	files: ['keep.js', 'q/keep.js', 'é/keep.js', 'éé/keep.js', 'qb/keep.js'],
});

// The matcher reads the same escape as a regular expression escape, so `a\b` became a word boundary and a single rule hid everything below a directory called `a`, and `a\w` became a character class that took `ab` and `a1b` with it.
matchesGit('escaped b in a rule', {
	gitignore: 'a\\b\n',
	files: ['a/b.txt', 'a/c.txt', 'ab', 'keep.txt'],
});

matchesGit('escaped w in a rule', {
	gitignore: 'a\\w\n',
	files: ['ab', 'a1b', 'aw', 'a/b.txt', 'keep.txt'],
});

// And an escape of a digit became a backreference, which named nothing at all.
matchesGit('escaped digit in a rule', {
	gitignore: 'a\\0b\n',
	files: ['a0b', 'axb', 'keep.txt'],
});

// Git reads the ignore files of the directory a symbolic link really is in, and the patterns built from those rules are matched against the paths that search returns. Reading a rule's directory against the path the caller gave put it outside the cwd, so the pattern lost the directory it belongs to and reached the whole tree. The directory an ignore file sits in is spliced into the patterns built from its rules, and that directory is a name like any other: a name holding a character the matcher reads as syntax broke the rules that file declared. A character class is glob syntax in both, but fast-glob reads `a[b]` as the class and as the literal brackets at once, so translating the rule into a pattern to skip with would have skipped a directory the rule does not exclude.
matchesGit('character class in a directory rule', {
	gitignore: 'a[b]/\n',
	files: ['a[b]/a.c', 'a[b]/x.txt', 'ab/y.txt'],
});

matchesGit('character class in a file rule', {
	gitignore: '[ab].txt\n',
	files: ['a.txt', 'b.txt', '[ab].txt', 'c.txt'],
});

matchesGit('rule in a directory whose name holds a character class', {
	gitignore: {'a[b]/.gitignore': 'sub/z.txt\n'},
	files: ['a[b]/sub/z.txt', 'a[b]/keep.txt'],
});

matchesGit('rule in a directory whose name holds a wildcard', {
	gitignore: {'a*b/.gitignore': 'sub/z.txt\n'},
	files: ['a*b/sub/z.txt', 'a*b/keep.txt', 'axb/sub/z.txt'],
});

// A backslash is an ordinary character in a name on POSIX, and the matcher reads it as an escape.
// eslint-disable-next-line unicorn/prefer-string-raw -- a backslash here is part of a name, not an escape
const backslashDirectory = 'a\\b';

matchesGit('rule in a directory whose name holds a backslash', {
	gitignore: {[`${backslashDirectory}/.gitignore`]: 'sub/z.txt\n'},
	files: [`${backslashDirectory}/sub/z.txt`, `${backslashDirectory}/keep.txt`, 'ab/other.txt'],
});

matchesGit('rule in a directory whose name holds a negation sign', {
	gitignore: {'!bang/.gitignore': 'sub/z.txt\n'},
	files: ['!bang/sub/z.txt', '!bang/keep.txt'],
});

// The directory an ignore file sits in is spliced into the patterns its rules are turned into, so a name the matcher reads as syntax has to be spelled out. A `#` opens a comment in it, and a directory whose name begins with one made every rule in its ignore file a comment, so none of them decided anything and the files they name came back in the results.
// The matcher trims a byte order mark off the start of a pattern, so a directory whose name opens with one moved the rules of its ignore file onto the directory of the same name without it.
matchesGit('rule in a directory whose name opens with a byte order mark', {
	gitignore: {'\u{FEFF}bom/.gitignore': '/a\n'},
	files: ['\u{FEFF}bom/a', '\u{FEFF}bom/keep', 'bom/a'],
});

matchesGit('rule in a directory whose name holds a hash', {
	gitignore: {'#hash/.gitignore': 'sub/z.txt\n', 'a#b/#c/.gitignore': 'sub/z.txt\n'},
	files: ['#hash/sub/z.txt', '#hash/sub/keep.txt', '#hash/other.txt', 'a#b/#c/sub/z.txt', 'a#b/#c/sub/keep.txt'],
});

test('a cwd reached through a symbolic link keeps the directory of each rule', async t => {
	const repository = createRepository({
		gitignore: {},
		files: ['top.js', 'sub/top.js', 'sub/other.txt'],
	});
	writeFile(repository, 'sub/.gitignore', 'top.js\n');

	const link = path.join(path.dirname(repository), `${path.basename(repository)}-link`);
	fs.symlinkSync(repository, link);
	t.after(() => {
		fs.unlinkSync(link);
	});

	const expected = relevant(gitLsFiles(repository));
	const options = {cwd: link, gitignore: true, dot: true};

	assert.deepStrictEqual(relevant(await globby('**/*', options)), expected);
	assert.deepStrictEqual(relevant(globbySync('**/*', options)), expected);
});

// Git does not normalize a `.` component in a pattern, so a rule written `./name` names a path that cannot exist. Rebasing one dropped the `./` and made it exclude a real file.
matchesGit('rule written with a leading `./` in a nested gitignore', {
	gitignore: {'d1/.gitignore': './a\n'},
	files: ['d1/a', 'd1/b', 'a'],
});

// A rule that is nothing but a separator names the directory that holds its own ignore file, which git never lets a rule exclude. Rebasing one left an empty body, which the matcher read as everything below that directory. A rule with a `..` segment names a path that steps out of the directory of its own ignore file, which git never matches: the pattern is literal, so nothing it names can exist. Rebasing one collapsed the `..` and excluded a real path instead.
matchesGit('rule with a parent-directory segment in a nested gitignore', {
	gitignore: {'sub/.gitignore': '../x\n'},
	files: ['x', 'y', 'sub/x', 'sub/y', 'sub/deep/x'],
});

matchesGit('rule that is only a parent-directory segment', {
	gitignore: {'sub/.gitignore': '..\n'},
	files: ['x', 'y', 'sub/x', 'sub/y', 'sub/deep/x'],
});

// A `.` segment is the same case: the pattern is literal, so `sub/a/.` names nothing and a rule of only `.` names the directory holding the ignore file.
matchesGit('rule with a dot segment in a nested gitignore', {
	gitignore: {'sub/.gitignore': 'a/.\n'},
	files: ['a', 'b', 'sub/a', 'sub/b'],
});

matchesGit('rule that is only a dot', {
	gitignore: {'sub/.gitignore': '.\n'},
	files: ['a', 'b', 'sub/a', 'sub/b'],
});

matchesGit('rule whose parent-directory segment is not one', {
	gitignore: {'sub/.gitignore': '..hidden\n'},
	files: ['..hidden', '..other', 'sub/..hidden', 'y'],
});

matchesGit('rule of only a separator in a nested gitignore', {
	gitignore: {'d1/.gitignore': '/\n'},
	files: ['d1/a', 'd1/b', 'a'],
});

matchesGit('rule of only a separator and a dot in a nested gitignore', {
	gitignore: {'d1/.gitignore': '/./\n'},
	files: ['d1/a', 'd1/b', 'a'],
});

// A rule is skipped by resolving it against the cwd, and a path that merely starts with two dots is not the parent directory: `...` is a name like any other. Reading it as the parent dropped the rule's own directory, which left the pattern reaching the whole tree.
matchesGit('rule in a directory whose name starts with two dots', {
	gitignore: {'.../.gitignore': 'top.js\n'},
	files: ['top.js', '.../top.js', '.../other.txt'],
});

matchesGit('rule in a directory whose name starts with two dots and a letter', {
	gitignore: {'..x/.gitignore': 'top.js\n'},
	files: ['top.js', '..x/top.js', '..x/other.txt'],
});

// "If there is a separator at the beginning [...] of the pattern, then the pattern is relative to the directory level of the particular .gitignore file itself." A pattern that is nothing but a separator still anchors, so `/keep.txt` there names that one file rather than every one below it.
matchesGit('anchored single-segment rule in a nested gitignore', {
	gitignore: {'sub/.gitignore': '/keep.txt\n'},
	files: ['app.js', 'sub/keep.txt', 'sub/nested/keep.txt', 'sub/nested/other.txt'],
});

// The other way round: a negation that only reaches the anchored path must not re-include the same name at every depth below it.
matchesGit('negated anchored single-segment rule in a nested gitignore', {
	gitignore: {'sub/.gitignore': 'x\n!/x\n'},
	files: ['sub/f.txt', 'sub/a/f.txt', 'sub/nested/x/f.txt'],
});

// Deciding whether a directory may be skipped compares a rule against the negations by name, and both sides are rule text rather than paths. The escapes have to be resolved before the comparison: `\*build` and `*build` name the same directory, and missing that would skip a directory the negation re-includes.
matchesGit('escaped-name rule re-included by an escaped-name negation', {
	gitignore: '\\*build/\n!\\*build\n',
	files: ['app.js', '*build/keep.js'],
});

// Escaping an ordinary character still names the unescaped directory. The matcher used for the pruning safety check must normalize the rule as well as the compared name, or it can skip the directory that the negation re-includes.
matchesGit('escaped ordinary character re-included by an escaped ordinary character negation', {
	gitignore: '\\c/\n!\\c\n',
	files: ['app.js', 'c/keep.js'],
});

// The ignore package does not match an escaped question mark literally, so the comparer must treat it as a possible match rather than pruning a directory Git re-includes.
matchesGit('escaped question mark re-included by an escaped question mark negation', {
	gitignore: '\\?/\n!\\?\n',
	files: ['app.js', '?/keep.js'],
});

// `\#name` is the documented way to ignore a name that starts with `#`, since a bare `#` opens a comment. The escape must not leak into the comparison against the `*.keep` negation.
matchesGit('escaped # rule beside a wildcard negation', {
	gitignore: '\\#hashname\n!*.keep\n',
	files: ['app.js', '#hashname', 'a.keep'],
});

// Backslash junk like this appears in real gitignore files (for example microsoft/data-formulator). The name is lowercase on purpose: git's own wildmatch lowercases the text but not the character behind a backslash, so on a case-insensitive checkout (`core.ignorecase`, the macOS default) an escaped uppercase letter never matches anything and git would be the odd one out.
matchesGit('backslash junk rule beside a wildcard negation', {
	gitignore: '\\.\\nul\n!*.keep\n',
	files: ['app.js', '.nul', 'a.keep'],
});

// The escaped rule ignores the directory, the glob negation names it back, and only then is the gitignore inside it reachable.
matchesGit('nested gitignore inside a directory re-included past an escaped rule', {
	gitignore: {
		'.gitignore': '\\#build/\n!*build\n',
		'#build/.gitignore': 'out.js\n',
	},
	files: ['app.js', '#build/keep.js', '#build/out.js'],
});

// The guard names carried out of the pruned ignore-file search are rule text too, so a negation in a gitignore found by that search is compared against them the same way.
matchesGit('deeper negation re-includes a directory ignored by an escaped rule', {
	gitignore: {
		'.gitignore': '\\#build\n',
		'sub/.gitignore': '!*build\n',
	},
	files: ['app.js', '#build/a.txt', 'sub/keep.js', 'sub/#build/b.txt'],
});

// A `#` only opens a comment at the start of a line, so `sub/#build` needs no escape to name a directory. Comparing that name against the negation feeds it to the ignore engine on its own, where the leading `#` would turn the whole name into a comment and stop it naming anything.
matchesGit('directory whose name starts with # re-included by a deeper negation', {
	gitignore: {
		'.gitignore': 'sub/#build\n',
		'sub/.gitignore': '!#build\n',
		'sub/#build/.gitignore': 'out.js\n',
	},
	files: ['app.js', 'sub/#build/keep.js', 'sub/#build/out.js'],
});

// The negation is compared against the name of the directory the rule anchors to, and that name is rule text: dropping the escape would leave `[abc]` behind, which names one of `a`, `b`, `c` rather than the directory literally called `[abc]`.
matchesGit('escaped character class rule re-included by a deeper negation', {
	gitignore: {
		'.gitignore': 'sub/\\[abc]/\n',
		'sub/.gitignore': '!\\[abc]\n',
		'sub/[abc]/.gitignore': 'out.js\n',
	},
	files: ['app.js', 'sub/[abc]/keep.js', 'sub/[abc]/out.js'],
});

// A byte order mark and CRLF line endings, common in files authored on Windows, are read the way git reads them.
matchesGit('gitignore with a leading byte order mark', {
	gitignore: '\u{FEFF}build/\n*.log\n',
	files: ['app.js', 'build/out.js', 'debug.log'],
});

// Git drops one line-ending carriage return whether or not a line feed follows it, so a file whose last line feed was lost still reads. Splitting on the pair alone left the return in the last rule.
matchesGit('gitignore whose last line ends with a carriage return', {
	gitignore: '*.txt\r',
	files: ['top.txt', 'other.log'],
});

// Only one of them goes, so two in a row is part of the rule and it names nothing.
matchesGit('gitignore whose last rule keeps a carriage return', {
	gitignore: '*.txt\r\r\n',
	files: ['top.txt', 'other.log'],
});

matchesGit('gitignore with CRLF line endings', {
	gitignore: 'build/\r\n*.log\r\n!keep.log\r\n',
	files: ['app.js', 'keep.log', 'drop.log', 'build/out.js', 'build/nested/deep.js'],
});

// In gitignore, characters like `+()` and `{}` are literal; micromatch reads them as syntax. Neither a rule nor a directory on the way to one may be misread.

matchesGit('rule naming a literal extglob-like directory', {
	gitignore: '/a+(b)/\n',
	files: ['app.js', 'a+(b)/ignored.js', 'ab/kept.js', 'abb/kept.js'],
});

matchesGit('bare rule naming a literal extglob-like directory', {
	gitignore: 'a+(b)\n',
	files: ['app.js', 'a+(b)/ignored.js', 'ab/kept.js', 'sub/abb/kept.js'],
});

matchesGit('rule naming a literal braces-like directory', {
	gitignore: '/{src,dist}/\n',
	files: ['app.js', '{src,dist}/ignored.js', 'src/kept.js', 'dist/kept.js'],
});

matchesGit('directory name containing micromatch syntax', {
	gitignore: {
		'lib+(v2)/.gitignore': 'node_modules/\n',
	},
	files: ['app.js', 'libv2/node_modules/x.js', 'lib+(v2)/node_modules/y.js', 'lib+(v2)/src.js'],
});

// `?` and `[...]` are wildcards gitignore shares with fast-glob, so a directory named by one is still pruned safely, unlike the literal `+()`/`{}` cases above.

matchesGit('single-character wildcard directory pattern', {
	gitignore: 'bui?d/\n',
	files: ['app.js', 'build/out.js', 'buiXd/deep/a.js'],
});

matchesGit('character-class directory pattern', {
	gitignore: '[bc]ache/\n',
	files: ['app.js', 'bache/a.js', 'cache/b.js', 'dache/keep.js'],
});

// An explicit `**/` prefix is legal and equivalent to a bare directory name.
matchesGit('directory rule with an explicit globstar prefix', {
	gitignore: '**/generated/\n',
	files: ['app.js', 'generated/a.js', 'src/generated/b.js'],
});

// Prune patterns are scoped to the cwd their rules were resolved against. A task that reaches outside the cwd through `../` must not inherit them.
test('prune patterns do not leak into parent-directory tasks', async () => {
	const root = createRepository({
		gitignore: {
			'a/.gitignore': 'mount/\n',
		},
		files: ['a/app.js', 'b/mount/file.js', 'b/other.js'],
	});
	const cwd = path.join(root, 'a');
	const options = {cwd, gitignore: true, dot: true};
	const expected = ['../b/mount/file.js', '../b/other.js'];

	const files = await globby('../b/**', options);
	assert.deepStrictEqual(files.map(String).sort(), expected);
	assert.deepStrictEqual(globbySync('../b/**', options).map(String).sort(), expected);
});

// A custom ignore file is not read until the search runs, so a negation in one can re-include a directory that the already-known gitignore rules would have pruned.
test('custom ignore file can re-include a directory skipped by the search', async () => {
	const cwd = createRepository({
		gitignore: 'build/\n',
		files: ['app.js', 'build/keep.js', 'build/out.js'],
	});
	writeFile(cwd, '.customignore', '!build/\n');
	writeFile(cwd, 'build/.customignore', 'out.js\n');

	const options = {
		cwd,
		gitignore: true,
		ignoreFiles: '**/.customignore',
		dot: true,
	};
	const expected = ['app.js', 'build/keep.js'];
	const clean = files => relevant(files).filter(file => !file.endsWith('.customignore'));

	assert.deepStrictEqual(clean(await globby('**/*', options)), expected);
	assert.deepStrictEqual(clean(globbySync('**/*', options)), expected);
});

// Git opens an ignore file without following a symbolic link, so a rule in one never applies. The search for ignore files does not follow them either, which keeps the two in step.
test('an ignore file reached through a symbolic link is not read', async () => {
	const cwd = createRepository({
		gitignore: {},
		files: ['app.js', 'a.log', 'rules.txt'],
	});

	fs.symlinkSync('rules.txt', path.join(cwd, '.gitignore'));

	const options = {cwd, gitignore: true, dot: true};
	const expected = relevant(gitLsFiles(cwd));

	assert.deepStrictEqual(relevant(await globby('**/*', options)), expected);
	assert.deepStrictEqual(relevant(globbySync('**/*', options)), expected);
});

// The same for a broken one: there is no file behind it to read, and no error to report either.
test('a broken symbolic link named as an ignore file is not read', async () => {
	const cwd = createRepository({
		gitignore: {},
		files: ['app.js', 'a.log'],
	});

	fs.symlinkSync('nowhere.txt', path.join(cwd, '.gitignore'));

	const options = {cwd, gitignore: true, dot: true};
	const expected = relevant(gitLsFiles(cwd));

	assert.deepStrictEqual(relevant(await globby('**/*', options)), expected);
	assert.deepStrictEqual(relevant(globbySync('**/*', options)), expected);
});

// A part of a rule that is nothing but stars is read as `**` however many of them there are. The matcher read one star per level of directory, so `***/1b` named nothing at the top of the tree and `a/***/b` named nothing at all, where git named both.
matchesGit('a globstar written as three stars', {
	gitignore: '***/1b\n',
	files: ['1b', 'a/1b', 'a/b/1b', 'ab', 'keep.js', 'x/y/1b'],
});

matchesGit('a globstar written as four stars', {
	gitignore: '****/1b\n',
	files: ['1b', 'a/1b', 'a/b/1b', 'ab', 'keep.js', 'x/y/1b'],
});

matchesGit('a globstar written as three stars in the middle of a rule', {
	gitignore: 'a/***/1b\n',
	files: ['1b', 'a/1b', 'a/b/1b', 'a/x/b/1b', 'ab', 'keep.js'],
});

matchesGit('a globstar written as three stars after a directory', {
	gitignore: 'a***/1b\n',
	files: ['1b', 'a/1b', 'a/b/1b', 'ab', 'keep.js'],
});

matchesGit('a globstar written as three stars before a wildcard', {
	gitignore: '****/*1b\n',
	files: ['1b', 'a/1b', 'a/b/1b', 'ab', 'keep.js'],
});

matchesGit('a globstar written as three stars beside a globstar', {
	gitignore: '**/**/1b\n***/2b\n',
	files: ['1b', 'a/1b', '2b', 'a/2b', 'a/b/2b', 'keep.js'],
});

// A separator inside a bracket expression is not a character the expression names, but a rule holding one is still a rule with a separator in it, and so one that is relative to the directory its own ignore file sits in. The separator is gone by the time that is decided, so `x[a/]y` reached the matcher as `xay` and matched at every depth, where git matches the one at the top.
matchesGit('a bracket expression holding a separator anchors the rule', {
	gitignore: 'x[a/]y\n',
	files: ['xay', 'b/xay', 'b/c/xay', 'ab', 'b/ab', 'keep.js'],
});

matchesGit('a bracket expression holding a separator, in a rule with another', {
	gitignore: 'p/x[a/b]y\nq/xay\n',
	files: ['p/xay', 'q/xay', 'p/b/xay', 'b/p/xay', 'keep.js'],
});

matchesGit('a bracket expression holding a separator, beside a trailing one', {
	gitignore: '[a]][b/]\n',
	files: ['a]b/x', 'a]b/1', 'a]bx', 'ab/a]b/1', 'a]b]', 'keep.js'],
});

// A rule of nothing but separators names no path, and a separator a backslash escapes is one of them as far as the rule is concerned: `/\//` and `\//` are the leading separator of the first and the escaped one of the second, with nothing either names. The matcher reads a backslash before a separator as nothing, so each of them arrived as a rule of two separators, and rebasing that onto the directory holding the ignore file left the pattern of that directory, which took every file below it out of the results where git excludes none.
matchesGit('a rule of nothing but separators, an escaped one included', {
	gitignore: {
		'.gitignore': '',
		'x/keep.txt': '',
		'x/.gitignore': '/\\//\n',
		'y/keep.txt': '',
		'y/.gitignore': '\\//\n',
		'z/keep.txt': '',
		'z/.gitignore': '//\n',
		'w/keep.txt': '',
		'w/.gitignore': '\\/\n',
	},
	files: ['app.js', 'x/keep.txt', 'y/keep.txt', 'z/keep.txt', 'w/keep.txt', 'x/deep/keep.txt'],
});

// A run of stars is a globstar where it is a whole segment of the rule, and a separator a backslash escapes is a separator, so `**\/aa` is the globstar `**` and the name `aa` and it names a file by that name at any depth below a directory. The run was read against the character right after it, which was the backslash, so the run came out as the one wildcard it is not, the rule reached the matcher as `*/aa`, and every file by that name below the first directory was taken out of the results where git keeps all of them. A globstar the escaped separator follows is not the one that stands for no directory at all either, so it is written as the directory that separator made obligatory: `**\/*` needs a separator in the path, which `**/*` reads as any number of directories including none.
const STAR_FILES = ['keep.js', 'aa', 'a.js', 'a/keep.js', 'a/aa', 'a/a.js', 'a/b/aa', 'a/b/keep.js', 'a/b/c/aa', 'a/b/c/keep.js', 'x/aa', 'x/keep.js', 'x/y/aa'];

for (const rule of [String.raw`**\/aa`, String.raw`**\/keep.js`, String.raw`a\/**`, String.raw`**\/*`, String.raw`**\/**`, String.raw`a**\/b`]) {
	matchesGit(`globstar beside an escaped separator: ${rule}`, {
		gitignore: `${rule}\n`,
		files: STAR_FILES,
	});
}

// Two backslashes before a separator are one literal backslash and then the separator, so the run of stars before them is beside a name that ends in a backslash, and not a whole segment.
const BACKSLASH_FILES = ['keep.js', String.raw`a\/b`, String.raw`x/a\/y`, String.raw`x/a\/keep.js`, 'x/y'];

for (const rule of [String.raw`**\\/`, String.raw`***\\/`, String.raw`x/**\\/y`, String.raw`**\\/y`]) {
	matchesGit(`run of stars before an escaped backslash and a separator: ${rule}`, {
		gitignore: `${rule}\n`,
		files: BACKSLASH_FILES,
	});
}

// The results and the predicate are two answers to one question, so a path the search hands back is a path the predicate does not call ignored. A rule that names a directory is asked about the directory as a path with a separator added, which is the only way a rule that ends in one can be told apart from one that names a name, so the filter asks that form of the question for every entry and keeps the ones that answer it.
test('the results hold nothing the predicate calls ignored', async () => {
	// Each rule gets a tree of its own, so the searches can all run at once rather than one after another over a file that only one of them should have read.
	const RULES = ['a/', 'a', 'a/**', '**/b/', 'x/y', '*/', '**/', 'drop.js', 'a/*', '!a/keep.js', 'a/b/', '**/deep/', 'a/b/deep/'];
	const wronglyKept = await Promise.all(RULES.map(async rule => {
		const cwd = temporaryDirectory();
		git(['init', '-q'], cwd);
		for (const directory of ['a', 'a/b', 'a/b/deep', 'x', 'x/y', 'sub']) {
			fs.mkdirSync(path.join(cwd, directory), {recursive: true});
		}

		for (const file of ['keep.js', 'a/keep.js', 'a/b/keep.js', 'a/b/deep/keep.js', 'sub/keep.js', 'x/keep.js', 'x/y/keep.js', 'drop.js', 'a/drop.js']) {
			fs.writeFileSync(path.join(cwd, file), '');
		}

		fs.writeFileSync(path.join(cwd, '.gitignore'), `${rule}\n`);

		const isIgnored = isGitIgnoredSync({cwd});
		const found = await runGlobby('**/*', {cwd, gitignore: true, onlyFiles: false});
		return found.filter(file => isIgnored(file)).sort();
	}));

	for (const [index, rule] of RULES.entries()) {
		assert.deepStrictEqual(wronglyKept[index], [], `${rule} keeps a path the predicate calls ignored`);
	}
});

// The directory an ignore file is read from is spliced into the patterns its rules are turned into, and the matcher reads a `!` and a `#` at the start of a pattern as a negation and a comment, so a directory whose name begins with either of them is spelled out in the base as well.
test('a directory whose name opens a negation or a comment', async () => {
	// Each name gets a tree of its own, so the five are all asked at once rather than one after another.
	const answers = await Promise.all(['#hash', '!bang', 'a#b', 'a!b', 'plain'].map(async name => {
		const root = path.join(temporaryDirectory(), name);
		fs.mkdirSync(path.join(root, 'sub'), {recursive: true});
		git(['init', '-q'], root);
		fs.writeFileSync(path.join(root, 'sub', '.gitignore'), 'drop.js\n');
		for (const file of ['keep.js', 'sub/keep.js', 'sub/drop.js']) {
			fs.writeFileSync(path.join(root, file), '');
		}

		const found = relevant(await runGlobby('**/*', {cwd: root, gitignore: true}));
		const isIgnored = await isGitIgnored({cwd: root});
		return {
			found,
			drop: isIgnored('sub/drop.js'),
			keep: isIgnored('sub/keep.js'),
			expected: relevant(gitLsFiles(root)),
		};
	}));

	for (const [index, name] of ['#hash', '!bang', 'a#b', 'a!b', 'plain'].entries()) {
		assert.deepStrictEqual(answers[index].found, answers[index].expected, `a directory called ${name}`);
		assert.ok(answers[index].drop, `a directory called ${name} decides about its own ignore file`);
		assert.ok(!answers[index].keep, `a directory called ${name} keeps what its rules do not name`);
	}
});

// A line of an ignore file is read as a C string, so a null byte ends it and whatever is behind that byte is no part of the rule: `a\0b` is the rule `a`, and a rule that begins with one is nothing at all. The byte was kept in the rule, so a regular expression was built with a null in it that named nothing, and `a` was kept in the results where git has it ignored.
matchesGit('a line of an ignore file ends at a null byte', {
	gitignore: 'a\u{0}b\nc.js\u{0}d\n\u{0}e\nkeep.js\u{0}\n',
	files: ['a', 'ab', 'c.js', 'cd', 'e', 'keep.js', 'drop.js'],
});

// The global ignore file and the repository's own are two sets of rules over one path list, and Git applies the lower-level file first and the higher-level one after, so a rule in either undoes a rule in the other. The option reads both at once, and has to weigh them the way Git does for the rules it can tell apart, which is every rule that names a path.
//
// Each pair is a test of its own, since the config a case reads is named in the environment of this process and two of them at once would read one another's.
const GLOBAL_AND_LOCAL_CASES = [
	// A rule in the repository keeps its own: a rule in the global file does not undo it.
	['!keep.js', 'drop.js\n!drop.js'],
	// A rule in the global file is undone by one in the repository.
	['*.log\n!keep.js', '!a/keep.js'],
	// The other way round: a rule in the repository is undone by one in the global file.
	['!a/', 'a/\nkeep.js'],
	// A rule in the global file that names a file is the nearest match, so a rule in the repository that re-includes a directory above it does not undo it: this is the answer for a global file of the ordinary shape, whose rules name files.
	['drop.js', '!sub/'],
	['*.log', '!a/'],
	['drop.js', '!node_modules/'],
];

const FILES_BESIDE_THE_GLOBAL_IGNORE_FILE = [
	['', 'keep.js'],
	['', 'drop.js'],
	['', 'a.log'],
	['', 'deep'],
	['a', 'keep.js'],
	['a', 'drop.js'],
	['a', 'a.log'],
	['a', 'deep'],
	['a/b', 'keep.js'],
	['a/b', 'drop.js'],
	['a/b', 'deep'],
	['sub', 'keep.js'],
	['sub', 'drop.js'],
	['node_modules', 'keep.js'],
	['node_modules', 'drop.js'],
	['K', 'keep.js'],
	['K', 'drop.js'],
];

for (const [global, local] of GLOBAL_AND_LOCAL_CASES) {
	test(`the global ignore file and the repository own, weighed together: ${JSON.stringify({global, local})}`, async t => {
		const {environment} = useGlobalGitignore(t, `${global}\n`);
		const cwd = createRepository({
			gitignore: `${local}\n`,
			directories: ['a', 'a/b', 'sub', 'node_modules', 'K'],
			files: FILES_BESIDE_THE_GLOBAL_IGNORE_FILE.map(([directory, file]) => path.join(directory, file)),
		});

		const listed = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {cwd, encoding: 'utf8', env: environment});
		const options = {cwd, gitignore: true, globalGitignore: true};
		assert.deepStrictEqual(relevant(await runGlobby('**/*', options)), relevant(listed.split('\0').filter(Boolean)));
	});
}

// The two ways of asking for a predicate are one question: the one that looks for `.gitignore` files and the one that looks for whatever files it is told to, which are the same question when the file it is told to is a `.gitignore`.
test('the two predicates agree about the same rules', async () => {
	const cwd = temporaryDirectory();
	git(['init', '-q'], cwd);
	for (const directory of ['a', 'a/b', 'sub', 'node_modules']) {
		fs.mkdirSync(path.join(cwd, directory), {recursive: true});
	}

	for (const [directory, rules] of [['', 'drop.js\n*.log\n!keep.js\n'], ['a', 'drop.js\n!keep.js\n'], ['a/b', '**/drop.js\n'], ['node_modules', '!keep.js\n']]) {
		writeFile(cwd, path.join(directory, '.gitignore'), rules);
	}

	for (const [directory, file] of [
		['', 'keep.js'],
		['', 'drop.js'],
		['', 'x.log'],
		['a', 'keep.js'],
		['a', 'drop.js'],
		['a/b', 'keep.js'],
		['a/b', 'drop.js'],
		['sub', 'keep.js'],
		['node_modules', 'keep.js'],
		['node_modules', 'drop.js'],
	]) {
		writeFile(cwd, path.join(directory, file), '');
	}

	const byName = await isIgnoredByIgnoreFiles(GITIGNORE_FILES_PATTERN, {cwd});
	const byGit = await isGitIgnored({cwd});
	for (const [directory, file] of [
		['', 'keep.js'],
		['', 'drop.js'],
		['', 'x.log'],
		['a', 'keep.js'],
		['a', 'drop.js'],
		['a/b', 'keep.js'],
		['a/b', 'drop.js'],
		['sub', 'keep.js'],
		['node_modules', 'keep.js'],
		['node_modules', 'drop.js'],
	]) {
		const name = directory === '' ? file : `${directory}/${file}`;
		assert.strictEqual(byName(name), byGit(name), `both predicates answer the same about ${name}`);
	}
});
