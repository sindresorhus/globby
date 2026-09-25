import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {temporaryDirectory} from 'tempy';
import {
	assertGlobalGitignoreFile,
	createCountingFs,
	setEmptyHomeDirectory,
	setEnvironmentVariables,
	setGitConfigGlobal,
	setHomeDirectoryEnvironmentVariables,
	writeFile,
	writeGitConfig,
	writeGlobalGitignore,
} from './_utilities.js';

// How the `globalGitignore` option reads the git config. The expected results were checked against git 2.54, and the value parsing is compared with `git config` directly.

const readExcludesFileWithGit = configFile => execFileSync('git', ['config', '--file', configFile, '--type=path', '--get', 'core.excludesfile'], {encoding: 'utf8'}).replace(/\n$/u, '');

// Each value is read the way `git config` reads it: quoted and unquoted parts, escapes, and comments.
for (const value of [
	'~/plain',
	'"~/quoted name"',
	'~/"my ign"/x',
	'"~/my" ign',
	'~/x "y"',
	'~/a"#"b',
	String.raw`~/my\\#x`,
	String.raw`~/a\tb`,
	String.raw`~/a\"b`,
	'~/inner  spaces   ; comment',
	'~/literal\ttab',
	'"~/a#b" #c',
	'"~/a"junk',
	'~/x"" y',
	'~/X-ignore#trailing',
	'~/X-ignore;trailing',
	'~/X-ignore #trailing',
	'~/X-ignore ;trailing',
]) {
	test(`reads the value ${value} the way git does`, async t => {
		const home = temporaryDirectory();
		setHomeDirectoryEnvironmentVariables(t, home);
		const configFile = writeGitConfig(home, `[core]\n\texcludesfile = ${value}\n`);
		setGitConfigGlobal(t, configFile);

		const filePath = readExcludesFileWithGit(configFile);
		assert.ok(path.isAbsolute(filePath));
		writeFile(filePath, '*.log\n');

		await assertGlobalGitignoreFile({}, {filePath, content: '*.log\n'});
	});
}

// Git expands `~/` and follows the path even when it leaves the home directory.
test('follows a home path that leaves the home directory', async t => {
	const directory = temporaryDirectory();
	const home = path.join(directory, 'home');
	setHomeDirectoryEnvironmentVariables(t, home);

	const globalIgnorePath = writeGlobalGitignore(directory, 'shared-ignore', '*.log\n');
	writeGitConfig(directory, '[core]\n\texcludesfile = ~/../shared-ignore\n', 'shared.gitconfig');
	setGitConfigGlobal(t, writeGitConfig(home, '[include]\n\tpath = ~/../shared.gitconfig\n'));

	await assertGlobalGitignoreFile({}, {filePath: globalIgnorePath, content: '*.log\n'});
});

// Git follows ten levels of `[include]` (the config file itself is not one) and fails at the eleventh. globby does not read the eleventh either.
for (const [levels, readsIt] of [[10, true], [11, false]]) {
	test(`${readsIt ? 'follows' : 'does not follow'} ${levels} include levels`, async t => {
		const directory = temporaryDirectory();
		setEmptyHomeDirectory(t);

		const globalIgnorePath = writeGlobalGitignore(directory, 'deep-ignore', '*.log\n');
		const deepestConfigFile = writeGitConfig(directory, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, `level-${levels}.gitconfig`);
		for (let level = levels - 1; level >= 0; level--) {
			writeGitConfig(directory, `[include]\n\tpath = level-${level + 1}.gitconfig\n`, `level-${level}.gitconfig`);
		}

		setGitConfigGlobal(t, path.join(directory, 'level-0.gitconfig'));
		const {fs: countingFs, getReadCount} = createCountingFs();

		await assertGlobalGitignoreFile({fs: countingFs}, readsIt ? {filePath: globalIgnorePath, content: '*.log\n'} : undefined);
		assert.equal(getReadCount(deepestConfigFile), readsIt ? 2 : 0);
	});
}

// Git fails on a config that includes itself. globby reads the include once, so a file that includes itself many times does not make the reads grow exponentially.
test('reads a config that includes itself many times once', async t => {
	const directory = temporaryDirectory();
	setEmptyHomeDirectory(t);

	const globalIgnorePath = writeGlobalGitignore(directory, 'X-ignore', '*.log\n');
	const selfInclude = '[include]\n\tpath = .gitconfig\n'.repeat(8);
	const configFile = writeGitConfig(directory, `[core]\n\texcludesfile = ${globalIgnorePath}\n${selfInclude}`);
	setGitConfigGlobal(t, configFile);
	const {fs: countingFs, getReadCount} = createCountingFs();

	await assertGlobalGitignoreFile({fs: countingFs}, {filePath: globalIgnorePath, content: '*.log\n'});
	assert.equal(getReadCount(configFile), 2);
});

// Whatever follows the closing bracket of a section header is not part of the name, and Git reads the section anyway.
for (const [label, remainder] of [['text', ' junk'], ['a hash', ' # a comment'], ['a semicolon', ' ; a comment'], ['nothing', '']]) {
	test(`reads a section header followed by ${label}`, async t => {
		const directory = temporaryDirectory();
		const globalIgnorePath = writeGlobalGitignore(directory, 'X-ignore', '*.log\n');
		setGitConfigGlobal(t, writeGitConfig(directory, `[core]${remainder}\n\texcludesfile = ${globalIgnorePath}\n`));

		await assertGlobalGitignoreFile({}, {filePath: globalIgnorePath, content: '*.log\n'});
	});
}

// Git expands an include where it stands, so of an include and a `core.excludesfile` in the same file, the one written last wins.
for (const [label, includeFirst] of [['after', true], ['before', false]]) {
	test(`reads an excludesfile written ${label} an include`, async t => {
		const directory = temporaryDirectory();
		const ownIgnorePath = writeGlobalGitignore(directory, 'A-ignore', '*.log\n');
		const includedIgnorePath = writeGlobalGitignore(directory, 'B-ignore', '*.txt\n');
		writeGitConfig(directory, `[core]\n\texcludesfile = ${includedIgnorePath}\n`, 'inc');
		const include = `[include]\n\tpath = ${path.join(directory, 'inc')}\n`;
		const own = `[core]\n\texcludesfile = ${ownIgnorePath}\n`;
		setGitConfigGlobal(t, writeGitConfig(directory, includeFirst ? include + own : own + include));

		await assertGlobalGitignoreFile({}, includeFirst ? {filePath: ownIgnorePath, content: '*.log\n'} : {filePath: includedIgnorePath, content: '*.txt\n'});
	});
}

// Git reads a key on a section header line as a key of that section.
test('reads an excludesfile written on the section header line', async t => {
	const directory = temporaryDirectory();
	const globalIgnorePath = writeGlobalGitignore(directory, 'X-ignore', '*.log\n');
	setGitConfigGlobal(t, writeGitConfig(directory, `[core] excludesfile = ${globalIgnorePath}\n`));

	await assertGlobalGitignoreFile({}, {filePath: globalIgnorePath, content: '*.log\n'});
});

// A `gitdir:` condition names the path of the `.git` directory, and Git resolves that through a symbolic link, so a cwd reached through one matches the real path.
test('matches a gitdir condition from a cwd reached through a symbolic link', async t => {
	const directory = temporaryDirectory();
	const repository = path.join(directory, 'repo');
	writeFile(path.join(repository, '.git', 'HEAD'), 'ref: refs/heads/main\n');

	const globalIgnorePath = writeGlobalGitignore(directory, 'X-ignore', '*.log\n');
	writeGitConfig(directory, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, 'inc');
	setGitConfigGlobal(t, writeGitConfig(directory, `[includeIf "gitdir:${path.join(repository, '.git')}"]\n\tpath = ${path.join(directory, 'inc')}\n`));

	const link = path.join(directory, 'link');
	fs.symlinkSync('repo', link);
	t.after(() => {
		fs.unlinkSync(link);
	});

	await assertGlobalGitignoreFile({cwd: link}, {filePath: globalIgnorePath, content: '*.log\n'});
});

// Git tests a condition against the real git directory first, and then against the one spelled through the symbolic link the search started from, which it can only do from the top of the work tree.
test('matches a gitdir condition written through a symbolic link from the top of the work tree', async t => {
	const directory = temporaryDirectory();
	const repository = path.join(directory, 'repo');
	writeFile(path.join(repository, '.git', 'HEAD'), 'ref: refs/heads/main\n');
	fs.mkdirSync(path.join(repository, 'sub'));

	const link = path.join(directory, 'link');
	fs.symlinkSync('repo', link);
	t.after(() => {
		fs.unlinkSync(link);
	});

	const globalIgnorePath = writeGlobalGitignore(directory, 'X-ignore', '*.log\n');
	writeGitConfig(directory, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, 'inc');
	setGitConfigGlobal(t, writeGitConfig(directory, `[includeIf "gitdir:${link}/"]\n\tpath = ${path.join(directory, 'inc')}\n`));

	setEnvironmentVariables(t, {XDG_CONFIG_HOME: path.join(directory, 'no-config')});

	await assertGlobalGitignoreFile({cwd: link}, {filePath: globalIgnorePath, content: '*.log\n'});
	await assertGlobalGitignoreFile({cwd: path.join(link, 'sub')}, undefined);
});

test('gitdir includes stay inactive without a repository and activate when one is created', async t => {
	const directory = temporaryDirectory();
	const globalIgnorePath = writeGlobalGitignore(directory, 'global-ignore', '*.log\n');
	const conditionalIgnorePath = writeGlobalGitignore(directory, 'conditional-ignore', '*.txt\n');
	const conditionalConfigFile = writeGitConfig(directory, `[core]\n\texcludesfile = ${conditionalIgnorePath}\n`, 'conditional-config');
	setGitConfigGlobal(t, writeGitConfig(directory, `[core]\n\texcludesfile = ${globalIgnorePath}\n[includeIf "gitdir:**"]\n\tpath = ${conditionalConfigFile}\n`));
	const {fs: countingFs, getReadCount} = createCountingFs();
	const options = {cwd: directory, fs: countingFs};

	await assertGlobalGitignoreFile(options, {filePath: globalIgnorePath, content: '*.log\n'});
	assert.equal(getReadCount(conditionalConfigFile), 0);

	fs.mkdirSync(path.join(directory, '.git'));
	await assertGlobalGitignoreFile(options, {filePath: conditionalIgnorePath, content: '*.txt\n'});
	assert.equal(getReadCount(conditionalConfigFile), 2);
});

// Creates a repository at `directory/repositoryName` and a global config whose `[includeIf condition]` brings in an excludes file.
const createRepositoryWithCondition = (directory, condition, {repositoryName = 'repo', configFileName = '.gitconfig'} = {}) => {
	const repository = path.join(directory, repositoryName);
	fs.mkdirSync(repository, {recursive: true});
	execFileSync('git', ['init', '--quiet'], {cwd: repository});

	const globalIgnorePath = writeGlobalGitignore(directory, 'X-ignore', '*.log\n');
	writeGitConfig(directory, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, 'inc');
	const configFile = writeGitConfig(directory, `[includeIf "${condition}"]\n\tpath = ${path.join(directory, 'inc')}\n`, configFileName);
	return {repository, configFile, globalIgnorePath};
};

// Git reads the predicate of an `includeIf` as it stands: the keyword is matched with its case, `gitdir/i:` being the one that ignores it, and the space after the colon is part of the pattern.
for (const [label, decorate, readsIt] of [
	['as written', value => value, true],
	['with a space after the colon', value => ` ${value}`, false],
	['with a trailing space', value => `${value} `, false],
	['in upper case', value => value.toUpperCase(), false],
	['in mixed case', value => `${value.slice(0, 4)}${value.slice(4).toUpperCase()}`, false],
	['as gitdir/i', value => value.replace('gitdir:', 'GitDir/i:'), false],
]) {
	test(`${readsIt ? 'reads' : 'does not read'} a gitdir condition ${label}`, async t => {
		const directory = temporaryDirectory();
		const {repository, configFile, globalIgnorePath} = createRepositoryWithCondition(directory, decorate(`gitdir:${path.join(directory, 'repo', '.git')}`));
		setGitConfigGlobal(t, configFile);
		setEmptyHomeDirectory(t);

		await assertGlobalGitignoreFile({cwd: repository}, readsIt ? {filePath: globalIgnorePath, content: '*.log\n'} : undefined);
	});
}

// The one form that ignores case is the one that spells it out, and it works on a path written in a case the repository does not use.
test('reads a gitdir/i condition against a path in another case', async t => {
	const directory = temporaryDirectory();
	const {repository, configFile, globalIgnorePath} = createRepositoryWithCondition(directory, `gitdir/i:${path.join(directory, 'repo', '.git')}`, {repositoryName: 'Repo'});
	setGitConfigGlobal(t, configFile);

	await assertGlobalGitignoreFile({cwd: repository}, {filePath: globalIgnorePath, content: '*.log\n'});
});

// Git expands the directory of the config file and wildmatches what is left with the `.` and `..` still in it.
for (const [label, condition, readsIt] of [
	['plain', 'gitdir:./repo/.git', true],
	// A run of stars is the globstar only as a whole segment, and one wildcard of a name anywhere else.
	['with a globstar segment', 'gitdir:./**/.git', true],
	['with a globstar segment of three stars', 'gitdir:./***/repo/.git', true],
	['with a run of stars ending a name', 'gitdir:./repo**', false],
	['with a run of stars across a separator', 'gitdir:./r**git', false],
	['with a run of stars inside a name', 'gitdir:./r**o/.git', true],
	['with a parent segment', 'gitdir:./../repo/.git', false],
	['with a second current directory', 'gitdir:././repo/.git', false],
	['with a parent segment in the middle', 'gitdir:./repo/../repo/.git', false],
	// Git reads `\\` as an escaped backslash, so the separator behind it is one an escape names, and wildmatch reads it as an ordinary separator.
	['with an escaped separator behind an escaped backslash', String.raw`gitdir:./repo\\/.git`, true],
]) {
	test(`${readsIt ? 'reads' : 'does not read'} a gitdir condition relative to the config file, ${label}`, async t => {
		const directory = temporaryDirectory();
		const {repository, configFile, globalIgnorePath} = createRepositoryWithCondition(directory, condition, {configFileName: 'config-in-parent'});
		setGitConfigGlobal(t, configFile);
		setEmptyHomeDirectory(t);

		await assertGlobalGitignoreFile({cwd: repository}, readsIt ? {filePath: globalIgnorePath, content: '*.log\n'} : undefined);
	});
}

for (const [repositoryName, readsIt] of [['repo', false], ['a/repo', true], ['a/b/repo', true]]) {
	test(`matches an escaped separator after a gitdir globstar for ${repositoryName}`, async t => {
		fs.mkdirSync('.ai-temporary', {recursive: true});
		const directory = fs.mkdtempSync(path.resolve('.ai-temporary/git-config-globstar-'));
		t.after(() => {
			fs.rmSync(directory, {recursive: true, force: true});
		});
		const {repository, configFile, globalIgnorePath} = createRepositoryWithCondition(directory, String.raw`gitdir:./**\\/repo/.git`, {repositoryName});
		setGitConfigGlobal(t, configFile);
		setEmptyHomeDirectory(t);
		setEnvironmentVariables(t, {GIT_CONFIG_NOSYSTEM: '1'});

		if (readsIt) {
			assert.equal(execFileSync('git', ['config', '--get', 'core.excludesfile'], {cwd: repository, encoding: 'utf8'}).trim(), globalIgnorePath);
		} else {
			assert.throws(() => execFileSync('git', ['config', '--get', 'core.excludesfile'], {cwd: repository, encoding: 'utf8'}), {status: 1});
		}

		await assertGlobalGitignoreFile({cwd: repository}, readsIt ? {filePath: globalIgnorePath, content: '*.log\n'} : undefined);
	});
}

for (const [directoryName, lookalike] of [
	[String.raw`a\b`, 'ab'],
	['a*b', 'axxb'],
	['a?b', 'axb'],
	['a[b]', 'ab'],
]) {
	test(`keeps the config directory ${directoryName} literal while matching a relative gitdir wildcard`, {skip: path.sep === '\\' && /[*?\\]/u.test(directoryName)}, async t => {
		const directory = temporaryDirectory();
		const {repository, configFile, globalIgnorePath} = createRepositoryWithCondition(directory, 'gitdir:./r*po/.git', {
			repositoryName: path.join(directoryName, 'repo'),
			configFileName: path.join(directoryName, 'config'),
		});
		setGitConfigGlobal(t, configFile);
		setEmptyHomeDirectory(t);
		setEnvironmentVariables(t, {GIT_CONFIG_NOSYSTEM: '1'});

		assert.equal(execFileSync('git', ['config', '--get', 'core.excludesfile'], {cwd: repository, encoding: 'utf8'}).trim(), globalIgnorePath);
		await assertGlobalGitignoreFile({cwd: repository}, {filePath: globalIgnorePath, content: '*.log\n'});

		const otherRepository = path.join(directory, lookalike, 'repo');
		fs.mkdirSync(otherRepository, {recursive: true});
		execFileSync('git', ['init', '--quiet'], {cwd: otherRepository});
		assert.throws(() => execFileSync('git', ['config', '--get', 'core.excludesfile'], {cwd: otherRepository, encoding: 'utf8'}), {status: 1});
		await assertGlobalGitignoreFile({cwd: otherRepository}, undefined);
	});
}

test('only resolves a relative gitdir condition for include paths', async t => {
	const directory = temporaryDirectory();
	const {repository, configFile, globalIgnorePath} = createRepositoryWithCondition(directory, 'gitdir:./repo/.git');
	fs.appendFileSync(configFile, '\tunused = first\n\tunused = second\n');
	setGitConfigGlobal(t, configFile);
	setEmptyHomeDirectory(t);

	let configResolutions = 0;
	const customFs = {
		...fs,
		realpathSync(filePath) {
			if (filePath === configFile) {
				configResolutions++;
			}

			return fs.realpathSync(filePath);
		},
	};

	await assertGlobalGitignoreFile({cwd: repository, fs: customFs}, {filePath: globalIgnorePath, content: '*.log\n'});
	assert.equal(configResolutions, 2, 'one resolution for the include path in each reader');
});

// Git resolves the directory of the config file through a symbolic link, so a `gitdir:` condition written relative to it names the real directory.
test('reads a gitdir condition relative to a config file reached through a symbolic link', async t => {
	const directory = temporaryDirectory();
	const home = path.join(directory, 'home');
	const {repository, globalIgnorePath} = createRepositoryWithCondition(home, 'gitdir:./repo/.git', {configFileName: 'config'});

	const link = path.join(directory, 'home-link');
	fs.symlinkSync(home, link);
	t.after(() => {
		fs.unlinkSync(link);
	});
	setGitConfigGlobal(t, path.join(link, 'config'));

	await assertGlobalGitignoreFile({cwd: repository}, {filePath: globalIgnorePath, content: '*.log\n'});
});

// Git resolves the config file itself, so when `~/.gitconfig` is a link into a dotfiles directory, a `gitdir:./` condition is relative to the dotfiles directory and not to the directory holding the link.
test('reads a gitdir condition relative to the real directory of a config file that is a symbolic link', async t => {
	const directory = temporaryDirectory();
	const dotfiles = path.join(directory, 'dotfiles');
	const {repository: repositoryBesideRealFile, globalIgnorePath} = createRepositoryWithCondition(dotfiles, 'gitdir:./repo/.git', {configFileName: 'gitconfig'});

	const home = path.join(directory, 'home');
	const repositoryBesideLink = path.join(home, 'repo');
	fs.mkdirSync(repositoryBesideLink, {recursive: true});
	execFileSync('git', ['init', '--quiet'], {cwd: repositoryBesideLink});
	const link = path.join(home, '.gitconfig');
	fs.symlinkSync(path.join(dotfiles, 'gitconfig'), link);
	setGitConfigGlobal(t, link);
	setEmptyHomeDirectory(t);

	await assertGlobalGitignoreFile({cwd: repositoryBesideRealFile}, {filePath: globalIgnorePath, content: '*.log\n'});
	await assertGlobalGitignoreFile({cwd: repositoryBesideLink}, undefined);
});

// A git directory named through a symbolic link is the same directory by another name, and Git reports it resolved, so a `gitdir:` condition written with the real path matches.
test('matches a gitdir condition for a git directory reached through a symbolic link', async t => {
	const directory = temporaryDirectory();
	const real = path.join(directory, 'real');
	const {repository, configFile, globalIgnorePath} = createRepositoryWithCondition(real, `gitdir:${path.join(real, 'main', '.git')}`, {repositoryName: 'main'});
	setGitConfigGlobal(t, configFile);
	const work = path.join(repository, 'work');
	fs.mkdirSync(work, {recursive: true});

	const link = path.join(directory, 'link');
	fs.symlinkSync(real, link);
	t.after(() => {
		fs.unlinkSync(link);
	});
	fs.writeFileSync(path.join(work, '.git'), `gitdir: ${path.join(link, 'main', '.git')}\n`);

	await assertGlobalGitignoreFile({cwd: work}, {filePath: globalIgnorePath, content: '*.log\n'});
});

// The `.git` of a repository can be a symbolic link to the `.git` directory of another, which Git reads as that directory, and answers for in both spellings, the link and the directory behind it. Reading it as a file failed, and the unresolved path was the only spelling held, so a condition written with the real path of the git directory never matched.
const createRepositoryWithLinkedGitDirectory = directory => {
	const store = path.join(directory, 'store', 'wt');
	fs.mkdirSync(store, {recursive: true});
	execFileSync('git', ['init', '--quiet'], {cwd: store});

	const repository = path.join(directory, 'repo');
	fs.mkdirSync(repository, {recursive: true});
	fs.symlinkSync(path.join(store, '.git'), path.join(repository, '.git'));
	fs.appendFileSync(path.join(store, '.git', 'config'), `\tworktree = ${repository}\n`);
	return repository;
};

test('matches a gitdir condition for a .git entry that is a symbolic link to a directory', async t => {
	const directory = temporaryDirectory();
	const repository = createRepositoryWithLinkedGitDirectory(directory);
	const globalIgnorePath = writeGlobalGitignore(directory, 'X-ignore', '*.log\n');
	writeGitConfig(directory, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, 'inc');
	setGitConfigGlobal(t, writeGitConfig(directory, `[includeIf "gitdir:${path.join(directory, 'store', 'wt', '.git')}"]\n\tpath = ${path.join(directory, 'inc')}\n`));

	await assertGlobalGitignoreFile({cwd: repository}, {filePath: globalIgnorePath, content: '*.log\n'});
});

test('matches a gitdir condition written with the link of a .git entry that is a symbolic link to a directory', async t => {
	const directory = temporaryDirectory();
	const repository = createRepositoryWithLinkedGitDirectory(directory);
	const globalIgnorePath = writeGlobalGitignore(directory, 'X-ignore', '*.log\n');
	writeGitConfig(directory, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, 'inc');
	setGitConfigGlobal(t, writeGitConfig(directory, `[includeIf "gitdir:${path.join(repository, '.git')}"]\n\tpath = ${path.join(directory, 'inc')}\n`));

	await assertGlobalGitignoreFile({cwd: repository}, {filePath: globalIgnorePath, content: '*.log\n'});
});

// The git directory is also tried in the spelling the cwd was reached through, so a condition written with the link of the repository matches from a cwd that is a link to it, the same as for a plain `.git` directory.
test('matches a gitdir condition for a .git entry that is a symbolic link to a directory, from a cwd reached through a symbolic link', async t => {
	const directory = temporaryDirectory();
	createRepositoryWithLinkedGitDirectory(directory);
	const link = path.join(directory, 'link');
	fs.symlinkSync('repo', link);
	t.after(() => {
		fs.unlinkSync(link);
	});

	const globalIgnorePath = writeGlobalGitignore(directory, 'X-ignore', '*.log\n');
	writeGitConfig(directory, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, 'inc');
	setGitConfigGlobal(t, writeGitConfig(directory, `[includeIf "gitdir:${path.join(link, '.git')}"]\n\tpath = ${path.join(directory, 'inc')}\n`));

	await assertGlobalGitignoreFile({cwd: link}, {filePath: globalIgnorePath, content: '*.log\n'});
});

// A section name is a quoted string, so Git unescapes it before the pattern in it is read: `\X` is a plain `X` (even `\r` or `\t`), and `\*` stays a wildcard.
for (const [label, fragment, readsIt] of [
	['a wildcard', String.raw`r\*po`, true],
	['a plain character', String.raw`r\Xpo`, true],
	['a letter that names a control character elsewhere', String.raw`\rXpo`, true],
	['a dot', String.raw`r\.po`, false],
]) {
	test(`${readsIt ? 'reads' : 'does not read'} a gitdir condition whose path escapes ${label}`, async t => {
		const directory = temporaryDirectory();
		const {repository, configFile, globalIgnorePath} = createRepositoryWithCondition(directory, `gitdir:${path.join(directory, fragment, '.git')}`, {repositoryName: 'rXpo'});
		setGitConfigGlobal(t, configFile);
		setEmptyHomeDirectory(t);

		await assertGlobalGitignoreFile({cwd: repository}, readsIt ? {filePath: globalIgnorePath, content: '*.log\n'} : undefined);
	});
}

test('an escaped closing bracket stays inside the quoted section name', async t => {
	const directory = temporaryDirectory();
	const condition = `gitdir:${path.join(directory, String.raw`r\]po`, '.git')}`;
	const {repository, configFile, globalIgnorePath} = createRepositoryWithCondition(directory, condition, {repositoryName: 'r]po'});
	setGitConfigGlobal(t, configFile);
	setEmptyHomeDirectory(t);

	await assertGlobalGitignoreFile({cwd: repository}, {filePath: globalIgnorePath, content: '*.log\n'});
});

// Two config files can both fail to be read, and the first of them is the one named, whichever read fails first.
test('names the first unreadable config file, whichever fails first', async t => {
	const homeDirectory = temporaryDirectory();
	setHomeDirectoryEnvironmentVariables(t, homeDirectory);
	setEnvironmentVariables(t, {
		GIT_CONFIG_GLOBAL: undefined,
		XDG_CONFIG_HOME: path.join(homeDirectory, '.config'),
	});

	// A directory where a config file should be cannot be read, which Git reports, unlike a file it may not read.
	const xdgConfigFile = path.join(homeDirectory, '.config', 'git', 'config');
	const homeConfigFile = path.join(homeDirectory, '.gitconfig');
	fs.mkdirSync(xdgConfigFile, {recursive: true});
	fs.mkdirSync(homeConfigFile);

	// The first of the two is the slow one, so whichever read reports its failure first is the second.
	const slowFirstConfig = {
		...fs,
		promises: {
			...fs.promises,
			async readFile(filePath, encoding) {
				if (filePath === xdgConfigFile) {
					await new Promise(resolve => {
						setTimeout(resolve, 25);
					});
				}

				return fs.promises.readFile(filePath, encoding);
			},
		},
	};

	const escapedPath = xdgConfigFile.replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`);
	const message = new RegExp(`^Failed to read git config at ${escapedPath}: EISDIR`, 'u');
	await assertGlobalGitignoreFile({fs: slowFirstConfig}, message);
});

// Git skips a user-level config file it may not read, without a word, but fails on an include it may not read.
test('skips a user-level config file it may not read, but not an include', async t => {
	const homeDirectory = temporaryDirectory();
	setHomeDirectoryEnvironmentVariables(t, homeDirectory);
	setEnvironmentVariables(t, {
		GIT_CONFIG_GLOBAL: undefined,
		XDG_CONFIG_HOME: path.join(homeDirectory, '.config'),
	});

	const globalIgnorePath = writeGlobalGitignore(homeDirectory, 'X-ignore', '*.log\n');
	const xdgConfigFile = writeGitConfig(homeDirectory, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, path.join('.config', 'git', 'config'));
	const includedFile = writeGitConfig(homeDirectory, '[user]\n', 'included');
	const homeConfigFile = writeGitConfig(homeDirectory, '[user]\n');
	fs.chmodSync(homeConfigFile, 0o000);
	t.after(() => {
		fs.chmodSync(homeConfigFile, 0o600);
		fs.chmodSync(includedFile, 0o600);
	});

	await assertGlobalGitignoreFile({}, {filePath: globalIgnorePath, content: '*.log\n'});

	fs.chmodSync(includedFile, 0o000);
	fs.appendFileSync(xdgConfigFile, `[include]\n\tpath = ${includedFile}\n`);
	await assertGlobalGitignoreFile({}, /^Failed to read git config at .*included: EACCES/u);
});

// Git reads a relative path in a config file, the one in `GIT_CONFIG_GLOBAL` too, from the top of the work tree, whichever directory below it the search starts in.
test('reads a relative GIT_CONFIG_GLOBAL from the top of the work tree', async t => {
	const repository = temporaryDirectory();
	writeFile(path.join(repository, '.git', 'HEAD'), 'ref: refs/heads/main\n');
	fs.mkdirSync(path.join(repository, 'sub'));
	const globalIgnorePath = writeGlobalGitignore(repository, 'X-ignore', '*.log\n');
	writeGitConfig(repository, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, 'relative.gitconfig');
	setGitConfigGlobal(t, 'relative.gitconfig');

	await assertGlobalGitignoreFile({cwd: path.join(repository, 'sub')}, {filePath: globalIgnorePath, content: '*.log\n'});
});

// Git 2.52 reads a path with a `:(optional)` prefix as the path, and a missing one as no file.
test('reads a path with the optional prefix', async t => {
	const directory = temporaryDirectory();
	const homeDirectory = setEmptyHomeDirectory(t);
	const globalIgnorePath = writeGlobalGitignore(directory, 'X-ignore', '*.log\n');
	setGitConfigGlobal(t, writeGitConfig(directory, `[core]\n\texcludesfile = :(optional)${globalIgnorePath}\n`));
	await assertGlobalGitignoreFile({}, {filePath: globalIgnorePath, content: '*.log\n'});

	setGitConfigGlobal(t, writeGitConfig(directory, `[core]\n\texcludesfile = :(optional)${path.join(directory, 'missing')}\n`));
	await assertGlobalGitignoreFile({}, undefined);

	// A missing optional path is no value at all, so the default ignore file applies.
	const defaultIgnorePath = path.join(homeDirectory, '.config', 'git', 'ignore');
	writeFile(defaultIgnorePath, '*.js\n');
	await assertGlobalGitignoreFile({}, {filePath: defaultIgnorePath, content: '*.js\n'});
});
