import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {temporaryDirectory} from 'tempy';
import {
	getIgnorePatternsAndPredicateSync,
	isGitIgnored,
	isGitIgnoredSync,
	isIgnoredByIgnoreFiles,
	isIgnoredByIgnoreFilesSync,
} from '../ignore.js';
import {globby, globbySync, globbyStream} from '../index.js';
import {
	assertGlobalGitignoreFile,
	createContextAwareFs,
	createTemporaryGitRepository,
	runGlobby,
	setEmptyHomeDirectory,
	setEnvironmentVariables,
	setGitConfigGlobal,
	createGlobalGitignoreConfig,
	writeFile,
	writeGitConfig,
	writeGlobalGitignore,
} from './_utilities.js';

const createGitRepositoryWithRedirectFile = () => {
	const repository = temporaryDirectory();
	const gitDirectory = path.join(repository, '.real-git');
	writeFile(path.join(gitDirectory, 'HEAD'), 'ref: refs/heads/main\n');
	writeFile(path.join(repository, '.git'), `gitdir: ${gitDirectory}\n`);
	return {repository, gitDirectory};
};

const createGlobalGitignoreFs = filesByPath => {
	const fsImplementation = createContextAwareFs();
	const readFileSync = fsImplementation.readFileSync.bind(fsImplementation);
	const readFile = fsImplementation.promises.readFile.bind(fsImplementation.promises);

	const getFileContent = filePath => filesByPath.get(path.resolve(String(filePath)));

	fsImplementation.readFileSync = function (filePath, ...arguments_) {
		if (this !== fsImplementation) {
			throw new Error('Detached readFileSync context');
		}

		return getFileContent(filePath) ?? readFileSync(filePath, ...arguments_);
	};

	fsImplementation.promises.readFile = async function (filePath, ...arguments_) {
		if (this !== fsImplementation.promises) {
			throw new Error('Detached promises.readFile context');
		}

		return getFileContent(filePath) ?? readFile(filePath, ...arguments_);
	};

	return fsImplementation;
};

// A project with `index.js`, `debug.log`, `src/app.js` and `src/error.log`.
const createProject = () => {
	const directory = temporaryDirectory();
	for (const file of ['index.js', 'debug.log', 'src/app.js', 'src/error.log']) {
		writeFile(path.join(directory, file));
	}

	return directory;
};

const createRepositoryWithGlobalAndLocalIgnore = (t, {globalIgnore, localIgnore, files}) => {
	const {configFile} = createGlobalGitignoreConfig(globalIgnore);
	setGitConfigGlobal(t, configFile);
	const repository = createTemporaryGitRepository();

	for (const file of files) {
		writeFile(path.join(repository, file));
	}

	writeFile(path.join(repository, '.gitignore'), localIgnore);

	return repository;
};

// The global patterns are read against the root directory: the git root when cwd is a subdirectory of a repository. Paths are relative to that root.
for (const {name, content, subdirectory, ignored = [], notIgnored = []} of [
	{
		name: 'extension pattern matches at any depth',
		content: '*.log\n',
		ignored: ['debug.log', 'src/debug.log', 'a/b/c/debug.log'],
		notIgnored: ['src/index.js'],
	},
	{
		name: 'root-anchored pattern only matches at the root',
		content: '/build\n',
		ignored: ['build/output.js'],
		notIgnored: ['src/build/output.js'],
	},
	{
		name: 'middle-slash pattern matches relative to the root',
		content: 'src/generated\n',
		ignored: ['src/generated/types.ts'],
		notIgnored: ['lib/src/generated/types.ts'],
	},
	{
		name: 'root-anchored pattern stays anchored to the git root when cwd is a subdirectory',
		content: '/build\n',
		subdirectory: 'sub',
		ignored: ['build/output.js'],
		notIgnored: ['sub/build/output.js'],
	},
	{
		name: 'middle-slash pattern stays anchored to the git root when cwd is a subdirectory',
		content: 'src/generated\n',
		subdirectory: 'sub',
		ignored: ['src/generated/types.ts'],
		notIgnored: ['sub/src/generated/types.ts'],
	},
	{
		name: 'negation patterns work',
		content: '*.log\n!important.log\n',
		ignored: ['debug.log'],
		notIgnored: ['important.log', 'src/index.js'],
	},
	{
		name: 'empty content does not ignore anything',
		content: '',
		notIgnored: ['debug.log', 'src/index.js'],
	},
	{
		name: 'comment-only content does not ignore anything',
		content: '# This is a comment\n# Another comment\n',
		notIgnored: ['debug.log', 'src/index.js'],
	},
]) {
	test(`global ignore matching - ${name}`, t => {
		const {configFile} = createGlobalGitignoreConfig(content);
		setGitConfigGlobal(t, configFile);
		const root = subdirectory ? createTemporaryGitRepository() : temporaryDirectory();
		const cwd = subdirectory ? path.join(root, subdirectory) : root;
		fs.mkdirSync(cwd, {recursive: true});
		for (const file of [...ignored, ...notIgnored]) {
			writeFile(path.join(root, file));
		}

		const {matcher} = getIgnorePatternsAndPredicateSync([], {cwd, globalGitignore: true});

		for (const file of ignored) {
			assert.ok(matcher(path.join(root, file)).ignored, `${file} is ignored`);
		}

		for (const file of notIgnored) {
			assert.ok(!matcher(path.join(root, file)).ignored, `${file} is not ignored`);
		}
	});
}

test('global ignore matching - files outside cwd are not ignored', t => {
	const {configFile} = createGlobalGitignoreConfig('*.log\n');
	setGitConfigGlobal(t, configFile);
	const {matcher} = getIgnorePatternsAndPredicateSync([], {cwd: temporaryDirectory(), globalGitignore: true});
	const outsidePath = path.join(temporaryDirectory(), 'debug.log');
	assert.ok(!matcher(outsidePath).ignored);
});

test('global ignore matching - works when the global ignore file is inside cwd', t => {
	const projectDirectory = temporaryDirectory();
	const globalIgnorePath = writeGlobalGitignore(projectDirectory, path.join('.config', 'git', 'ignore'), '*.log\n');
	const configFile = writeGitConfig(temporaryDirectory(), `[core]\n\texcludesfile = ${JSON.stringify(globalIgnorePath)}\n`);
	setGitConfigGlobal(t, configFile);
	const {matcher} = getIgnorePatternsAndPredicateSync([], {cwd: projectDirectory, globalGitignore: true});

	assert.ok(matcher(path.join(projectDirectory, 'debug.log')).ignored);
	assert.ok(matcher(path.join(projectDirectory, 'src', 'debug.log')).ignored);
	assert.ok(!matcher(path.join(projectDirectory, 'src', 'index.js')).ignored);
});

// Each case sets up the environment and returns the options and the result that `getGlobalGitignoreFile` and `getGlobalGitignoreFileAsync` must both give (a RegExp for the error message).
const globalGitignoreFileCases = {
	'reads the configured file'(t) {
		const {globalIgnorePath, configFile} = createGlobalGitignoreConfig('*.log\n*.tmp\n');
		setGitConfigGlobal(t, configFile);
		return {expected: {filePath: globalIgnorePath, content: '*.log\n*.tmp\n'}};
	},
	'GIT_CONFIG_GLOBAL empty string still uses the default ignore file'(t) {
		const homeDirectory = setEmptyHomeDirectory(t);
		const defaultGlobalIgnorePath = writeGlobalGitignore(homeDirectory, path.join('.config', 'git', 'ignore'), '*.log\n');
		setGitConfigGlobal(t, '');
		return {expected: {filePath: defaultGlobalIgnorePath, content: '*.log\n'}};
	},
	'returns undefined when core.excludesfile is unset and there is no default ignore file'(t) {
		const homeDirectory = setEmptyHomeDirectory(t);
		setGitConfigGlobal(t, writeGitConfig(homeDirectory, '[user]\n\tname = Test\n'));
		return {expected: undefined};
	},
	'falls back to the default ignore file when core.excludesfile is unset'(t) {
		const homeDirectory = setEmptyHomeDirectory(t);
		const defaultGlobalIgnorePath = writeGlobalGitignore(homeDirectory, path.join('.config', 'git', 'ignore'), '*.log\n');
		setGitConfigGlobal(t, writeGitConfig(homeDirectory, '[user]\n\tname = Test\n'));
		setEnvironmentVariables(t, {XDG_CONFIG_HOME: undefined});
		return {expected: {filePath: defaultGlobalIgnorePath, content: '*.log\n'}};
	},
	'treats an empty XDG_CONFIG_HOME as ~/.config'(t) {
		const homeDirectory = setEmptyHomeDirectory(t);
		const globalIgnorePath = writeGlobalGitignore(homeDirectory, 'xdg.gitignore_global', '*.log\n');
		writeGitConfig(homeDirectory, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, path.join('.config', 'git', 'config'));
		setEnvironmentVariables(t, {GIT_CONFIG_GLOBAL: undefined, XDG_CONFIG_HOME: ''});
		return {expected: {filePath: globalIgnorePath, content: '*.log\n'}};
	},
	'~/.gitconfig overrides the XDG config'(t) {
		const homeDirectory = setEmptyHomeDirectory(t);
		const xdgGlobalIgnorePath = writeGlobalGitignore(homeDirectory, 'xdg.gitignore_global', '*.log\n');
		const homeGlobalIgnorePath = writeGlobalGitignore(homeDirectory, '.gitignore_global', '*.tmp\n');
		writeGitConfig(homeDirectory, `[core]\n\texcludesfile = ${xdgGlobalIgnorePath}\n`, path.join('.config', 'git', 'config'));
		writeGitConfig(homeDirectory, `[core]\n\texcludesfile = ${homeGlobalIgnorePath}\n`);
		setEnvironmentVariables(t, {GIT_CONFIG_GLOBAL: undefined});
		return {expected: {filePath: homeGlobalIgnorePath, content: '*.tmp\n'}};
	},
	'uses the XDG config when ~/.gitconfig is absent'(t) {
		const homeDirectory = setEmptyHomeDirectory(t);
		const globalIgnorePath = writeGlobalGitignore(homeDirectory, 'xdg.gitignore_global', '*.log\n');
		writeGitConfig(homeDirectory, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, path.join('.config', 'git', 'config'));
		setEnvironmentVariables(t, {GIT_CONFIG_GLOBAL: undefined});
		return {expected: {filePath: globalIgnorePath, content: '*.log\n'}};
	},
	'an empty excludesfile overrides an older config'(t) {
		const homeDirectory = setEmptyHomeDirectory(t);
		const globalIgnorePath = writeGlobalGitignore(homeDirectory, '.gitignore_global', '*.log\n');
		writeGitConfig(homeDirectory, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, path.join('.config', 'git', 'config'));
		writeGitConfig(homeDirectory, '[core]\n\texcludesfile =\n');
		setEnvironmentVariables(t, {GIT_CONFIG_GLOBAL: undefined});
		return {expected: undefined};
	},
	'returns undefined when GIT_CONFIG_GLOBAL names a file that does not exist'(t) {
		const homeDirectory = setEmptyHomeDirectory(t);
		setGitConfigGlobal(t, path.join(homeDirectory, 'nonexistent.gitconfig'));
		return {expected: undefined};
	},
	'returns undefined when the configured file does not exist'(t) {
		const directory = temporaryDirectory();
		setGitConfigGlobal(t, writeGitConfig(directory, `[core]\n\texcludesfile = ${path.join(directory, 'nonexistent.gitignore')}\n`));
		return {expected: undefined};
	},
	'throws when the configured path is not a readable file'(t) {
		const directory = temporaryDirectory();
		const invalidPath = path.join(directory, 'not-a-file');
		fs.mkdirSync(invalidPath);
		setGitConfigGlobal(t, writeGitConfig(directory, `[core]\n\texcludesfile = ${invalidPath}\n`));
		return {expected: /^Failed to read ignore file at .*not-a-file/u};
	},
	'throws when the git config file is not readable'(t) {
		const configPath = path.join(temporaryDirectory(), '.gitconfig');
		fs.mkdirSync(configPath);
		setGitConfigGlobal(t, configPath);
		return {expected: /^Failed to read git config at .*\.gitconfig/u};
	},
	'suppressErrors skips an unreadable git config file'(t) {
		setEmptyHomeDirectory(t);
		const configPath = path.join(temporaryDirectory(), '.gitconfig');
		fs.mkdirSync(configPath);
		setGitConfigGlobal(t, configPath);
		return {options: {suppressErrors: true}, expected: undefined};
	},
	'recognizes a case-insensitive [core] section'(t) {
		const directory = temporaryDirectory();
		const globalIgnorePath = writeGlobalGitignore(directory, 'X-ignore', '*.log\n');
		setGitConfigGlobal(t, writeGitConfig(directory, `[Core]\n\texcludesfile = ${globalIgnorePath}\n`));
		return {expected: {filePath: globalIgnorePath, content: '*.log\n'}};
	},
	'ignores excludesfile outside the [core] section'(t) {
		setEmptyHomeDirectory(t);
		const directory = temporaryDirectory();
		const globalIgnorePath = writeGlobalGitignore(directory, 'X-ignore', '*.log\n');
		setGitConfigGlobal(t, writeGitConfig(directory, `[user]\n\texcludesfile = ${globalIgnorePath}\n`));
		return {expected: undefined};
	},
	'a later core section overrides an earlier one'(t) {
		const directory = temporaryDirectory();
		const firstGlobalIgnorePath = writeGlobalGitignore(directory, 'first.gitignore_global', '*.log\n');
		const secondGlobalIgnorePath = writeGlobalGitignore(directory, 'second.gitignore_global', '*.tmp\n');
		setGitConfigGlobal(t, writeGitConfig(directory, `[core]\n\texcludesfile = ${firstGlobalIgnorePath}\n[core]\n\texcludesfile = ${secondGlobalIgnorePath}\n`));
		return {expected: {filePath: secondGlobalIgnorePath, content: '*.tmp\n'}};
	},
	// Git takes a relative `core.excludesfile` from the top of the working tree, not from the config file that declared it. Outside a repository the top of the working tree is the cwd.
	'resolves a relative excludesfile against the working tree'(t) {
		const cwd = temporaryDirectory();
		const globalIgnorePath = writeGlobalGitignore(cwd, 'relative.gitignore_global', '*.log\n');
		setGitConfigGlobal(t, writeGitConfig(temporaryDirectory(), '[core]\n\texcludesfile = relative.gitignore_global\n'));
		return {options: {cwd}, expected: {filePath: globalIgnorePath, content: '*.log\n'}};
	},
	'resolves a relative excludesfile against the working tree when cwd is a repository subdirectory'(t) {
		const repository = createTemporaryGitRepository();
		const subdirectory = path.join(repository, 'sub');
		fs.mkdirSync(subdirectory);
		const globalIgnorePath = writeGlobalGitignore(repository, 'relative.gitignore_global', '*.log\n');
		setGitConfigGlobal(t, writeGitConfig(temporaryDirectory(), '[core]\n\texcludesfile = relative.gitignore_global\n'));
		return {options: {cwd: subdirectory}, expected: {filePath: globalIgnorePath, content: '*.log\n'}};
	},
	'does not resolve a relative excludesfile against the declaring config file'(t) {
		const configDirectory = temporaryDirectory();
		writeGlobalGitignore(configDirectory, 'relative.gitignore_global', '*.log\n');
		setGitConfigGlobal(t, writeGitConfig(configDirectory, '[core]\n\texcludesfile = relative.gitignore_global\n'));
		return {options: {cwd: createTemporaryGitRepository()}, expected: undefined};
	},
	'resolves a relative excludesfile from an included config against the working tree'(t) {
		const directory = temporaryDirectory();
		const cwd = temporaryDirectory();
		const globalIgnorePath = writeGlobalGitignore(cwd, 'included.gitignore_global', '*.log\n');
		writeGitConfig(directory, '[core]\n\texcludesfile = included.gitignore_global\n', path.join('includes', 'included.gitconfig'));
		setGitConfigGlobal(t, writeGitConfig(directory, '[include]\n\tpath = includes/included.gitconfig\n'));
		return {options: {cwd}, expected: {filePath: globalIgnorePath, content: '*.log\n'}};
	},
	'reads excludesfile from an included config'(t) {
		const directory = temporaryDirectory();
		const globalIgnorePath = writeGlobalGitignore(directory, 'included.gitignore_global', '*.log\n');
		const includedConfigPath = writeGitConfig(directory, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, 'included.gitconfig');
		setGitConfigGlobal(t, writeGitConfig(directory, `[include]\n\tpath = ${includedConfigPath}\n`));
		return {expected: {filePath: globalIgnorePath, content: '*.log\n'}};
	},
	'resolves relative include paths from the including config file'(t) {
		const directory = temporaryDirectory();
		const globalIgnorePath = writeGlobalGitignore(directory, 'relative-include.gitignore_global', '*.log\n');
		writeGitConfig(directory, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, path.join('includes', 'included.gitconfig'));
		setGitConfigGlobal(t, writeGitConfig(directory, '[include]\n\tpath = includes/included.gitconfig\n'));
		return {expected: {filePath: globalIgnorePath, content: '*.log\n'}};
	},
	'reads excludesfile from nested included configs'(t) {
		const directory = temporaryDirectory();
		const globalIgnorePath = writeGlobalGitignore(directory, 'nested.gitignore_global', '*.log\n');
		writeGitConfig(directory, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, path.join('includes', 'deep.gitconfig'));
		writeGitConfig(directory, '[include]\n\tpath = deep.gitconfig\n', path.join('includes', 'middle.gitconfig'));
		setGitConfigGlobal(t, writeGitConfig(directory, '[include]\n\tpath = includes/middle.gitconfig\n'));
		return {expected: {filePath: globalIgnorePath, content: '*.log\n'}};
	},
	'applies repeated includes in order'(t) {
		const directory = temporaryDirectory();
		const firstGlobalIgnorePath = writeGlobalGitignore(directory, 'first.gitignore_global', '*.log\n');
		const secondGlobalIgnorePath = writeGlobalGitignore(directory, 'second.gitignore_global', '*.tmp\n');
		const includedConfigPath = writeGitConfig(directory, `[core]\n\texcludesfile = ${firstGlobalIgnorePath}\n`, 'repeated.gitconfig');
		setGitConfigGlobal(t, writeGitConfig(directory, `[include]\n\tpath = ${includedConfigPath}\n[core]\n\texcludesfile = ${secondGlobalIgnorePath}\n[include]\n\tpath = ${includedConfigPath}\n`));
		return {expected: {filePath: firstGlobalIgnorePath, content: '*.log\n'}};
	},
	'a config that includes itself stops at the include depth limit'(t) {
		const directory = temporaryDirectory();
		setGitConfigGlobal(t, writeGitConfig(directory, `[include]\n\tpath = ${path.join(directory, '.gitconfig')}\n[core]\n\texcludesfile = nonexistent\n`));
		return {expected: undefined};
	},
	'configs that include each other stop at the include depth limit'(t) {
		const directory = temporaryDirectory();
		const configA = path.join(directory, 'a.gitconfig');
		const configB = path.join(directory, 'b.gitconfig');
		writeFile(configA, `[include]\n\tpath = ${configB}\n`);
		writeFile(configB, `[include]\n\tpath = ${configA}\n[core]\n\texcludesfile = nonexistent\n`);
		setGitConfigGlobal(t, configA);
		return {expected: undefined};
	},
	'reads excludesfile from an includeIf config'(t) {
		const repository = createTemporaryGitRepository();
		const directory = temporaryDirectory();
		const globalIgnorePath = writeGlobalGitignore(directory, 'include-if.gitignore_global', '*.log\n');
		const includedConfigPath = writeGitConfig(directory, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, 'include-if.gitconfig');
		setGitConfigGlobal(t, writeGitConfig(directory, `[includeIf "gitdir:${path.join(repository, '.git')}"]\n\tpath = ${includedConfigPath}\n`));
		return {options: {cwd: repository}, expected: {filePath: globalIgnorePath, content: '*.log\n'}};
	},
	'reads excludesfile from an includeIf gitdir config containing ] in the pattern'(t) {
		const repository = createTemporaryGitRepository();
		const directory = temporaryDirectory();
		const repositoryName = path.basename(repository);
		const bracketPattern = `${repositoryName[0]}[${repositoryName[1]}]${repositoryName.slice(2)}`;
		const globalIgnorePath = writeGlobalGitignore(directory, 'include-if-bracket.gitignore_global', '*.log\n');
		const includedConfigPath = writeGitConfig(directory, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, 'include-if-bracket.gitconfig');
		const gitDirectoryPattern = path.join(path.dirname(repository), bracketPattern, '.git');
		setGitConfigGlobal(t, writeGitConfig(directory, `[includeIf "gitdir:${gitDirectoryPattern}"]\n\tpath = ${includedConfigPath}\n`));
		return {options: {cwd: repository}, expected: {filePath: globalIgnorePath, content: '*.log\n'}};
	},
	'ignores unsupported non-gitdir includeIf conditions'(t) {
		setEmptyHomeDirectory(t);
		const directory = temporaryDirectory();
		const globalIgnorePath = writeGlobalGitignore(directory, 'include-if-onbranch.gitignore_global', '*.log\n');
		const includedConfigPath = writeGitConfig(directory, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, 'include-if-onbranch.gitconfig');
		setGitConfigGlobal(t, writeGitConfig(directory, `[includeIf "onbranch:main"]\n\tpath = ${includedConfigPath}\n`));
		return {options: {cwd: createTemporaryGitRepository()}, expected: undefined};
	},
	'uses the provided fs'(t) {
		const cwd = temporaryDirectory();
		const configPath = path.join(cwd, 'virtual.gitconfig');
		const globalIgnorePath = path.join(cwd, 'virtual.gitignore_global');
		const fsImplementation = createGlobalGitignoreFs(new Map([
			[configPath, `[core]\n\texcludesfile = ${globalIgnorePath}\n`],
			[globalIgnorePath, '*.log\n'],
		]));
		setGitConfigGlobal(t, configPath);
		return {options: {cwd, fs: fsImplementation}, expected: {filePath: globalIgnorePath, content: '*.log\n'}};
	},
	'uses the provided fs for an includeIf config when .git is a redirect file'(t) {
		const {repository, gitDirectory} = createGitRepositoryWithRedirectFile();
		const directory = temporaryDirectory();
		const globalIgnorePath = writeGlobalGitignore(directory, 'include-if-worktree.gitignore_global', '*.log\n');
		const includedConfigPath = writeGitConfig(directory, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, 'include-if-worktree.gitconfig');
		setGitConfigGlobal(t, writeGitConfig(directory, `[includeIf "gitdir:${gitDirectory}"]\n\tpath = ${includedConfigPath}\n`));
		return {options: {cwd: repository, fs: createContextAwareFs()}, expected: {filePath: globalIgnorePath, content: '*.log\n'}};
	},
};

for (const [name, setUp] of Object.entries(globalGitignoreFileCases)) {
	test(`getGlobalGitignoreFile - ${name}`, async t => {
		const {options, expected} = setUp(t);
		await assertGlobalGitignoreFile(options, expected);
	});
}

// The gitdir condition is a glob matched against the path of the .git directory, and a trailing slash means "this directory and everything in it". Each pattern below either names this repository, so the include is read, or names something else, so it is not.
test('getGlobalGitignoreFile - reads an includeIf gitdir config only when the pattern names the repository', async t => {
	const repository = createTemporaryGitRepository();
	const directory = temporaryDirectory();
	setEmptyHomeDirectory(t);
	const repositoryName = path.basename(repository);
	const patterns = [
		[`${repository}/`, true],
		[path.join(repository, '.git'), true],
		['**/.git', true],
		[`${repository}/*`, true],
		[`${repository}/**/*`, true],
		[`${repository}/.gi*`, true],
		[repository, false],
		[`**/${repositoryName}`, false],
		[`${repository}/*/deep`, false],
		['/nowhere', false],
	];

	for (const [index, [pattern, expected]] of patterns.entries()) {
		const globalIgnorePath = writeGlobalGitignore(directory, `include-if-${index}.gitignore_global`, '*.log\n');
		const includedConfigPath = writeGitConfig(directory, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, `include-if-${index}.gitconfig`);
		setGitConfigGlobal(t, writeGitConfig(directory, `[includeIf "gitdir:${pattern}"]\n\tpath = ${includedConfigPath}\n`, `include-if-${index}.gitconfig-global`));

		// eslint-disable-next-line no-await-in-loop
		await assertGlobalGitignoreFile({cwd: repository}, expected ? {filePath: globalIgnorePath, content: '*.log\n'} : undefined);
	}
});

test('globalGitignore option - filters files matching global patterns', async t => {
	const {configFile} = createGlobalGitignoreConfig('*.log\n');
	setGitConfigGlobal(t, configFile);

	const result = await runGlobby('**/*', {cwd: createProject(), globalGitignore: true});
	assert.deepStrictEqual(result.sort(), ['index.js', 'src/app.js']);
});

test('globalGitignore option - disabled by default', async t => {
	const {configFile} = createGlobalGitignoreConfig('*.log\n');
	setGitConfigGlobal(t, configFile);

	const result = await runGlobby('**/*', {cwd: createProject()});
	assert.deepStrictEqual(result.sort(), ['debug.log', 'index.js', 'src/app.js', 'src/error.log']);
});

test('globalGitignore option - suppressErrors skips an unreadable git config file', async t => {
	setEmptyHomeDirectory(t);
	const configPath = path.join(temporaryDirectory(), '.gitconfig');
	fs.mkdirSync(configPath);
	setGitConfigGlobal(t, configPath);
	const projectDirectory = createProject();

	await assert.rejects(globby('**/*', {cwd: projectDirectory, globalGitignore: true}), {message: /^Failed to read git config at /u});
	const result = await runGlobby('**/*', {cwd: projectDirectory, globalGitignore: true, suppressErrors: true});
	assert.deepStrictEqual(result.sort(), ['debug.log', 'index.js', 'src/app.js', 'src/error.log']);
});

test('globalGitignore option - uses the provided fs', async t => {
	const projectDirectory = createProject();
	const configPath = path.join(projectDirectory, 'virtual.gitconfig');
	const globalIgnorePath = path.join(projectDirectory, 'virtual.gitignore_global');
	const fsImplementation = createGlobalGitignoreFs(new Map([
		[configPath, `[core]\n\texcludesfile = ${globalIgnorePath}\n`],
		[globalIgnorePath, '*.log\n'],
	]));
	setGitConfigGlobal(t, configPath);

	const result = await runGlobby('**/*', {cwd: projectDirectory, fs: fsImplementation, globalGitignore: true});
	assert.deepStrictEqual(result.sort(), ['index.js', 'src/app.js']);
});

test('globalGitignore option - root-anchored patterns stay anchored to the git root when cwd is a subdirectory', async t => {
	const repository = createTemporaryGitRepository();
	const subdirectory = path.join(repository, 'sub');
	const {configFile} = createGlobalGitignoreConfig('/build\n');
	setGitConfigGlobal(t, configFile);

	writeFile(path.join(subdirectory, 'build', 'output.js'));
	writeFile(path.join(subdirectory, 'index.js'));

	const result = await runGlobby('**/*', {cwd: subdirectory, globalGitignore: true});
	assert.deepStrictEqual(result.sort(), ['build/output.js', 'index.js']);
});

test('globalGitignore option - combined with the gitignore option filters from both', async t => {
	const repository = createRepositoryWithGlobalAndLocalIgnore(t, {
		globalIgnore: '*.log\n',
		localIgnore: '*.tmp\n',
		files: ['index.js', 'debug.log', 'build.tmp', 'src/app.js', 'src/error.log'],
	});

	const result = await runGlobby('**/*', {cwd: repository, gitignore: true, globalGitignore: true});
	assert.deepStrictEqual(result.sort(), ['index.js', 'src/app.js']);
});

for (const {name, globalIgnore, localIgnore, files, expected} of [
	{
		name: 'repo .gitignore negation overrides a global ignore',
		globalIgnore: '*.log\n',
		localIgnore: '!debug.log\n',
		files: ['index.js', 'debug.log', 'error.log'],
		expected: ['debug.log', 'index.js'],
	},
	{
		name: 'repo .gitignore negation does not override a globally ignored parent directory',
		globalIgnore: 'logs/\n',
		localIgnore: '!logs/important.log\n',
		files: ['index.js', 'logs/important.log'],
		expected: ['index.js'],
	},
	{
		name: 'repo .gitignore can re-include a globally ignored directory before a file negation',
		globalIgnore: 'logs/\n',
		localIgnore: '!logs/\n!logs/important.log\n',
		files: ['index.js', 'logs/important.log'],
		expected: ['index.js', 'logs/important.log'],
	},
]) {
	test(`globalGitignore option - ${name}`, async t => {
		const repository = createRepositoryWithGlobalAndLocalIgnore(t, {globalIgnore, localIgnore, files});
		const result = await runGlobby('**/*', {cwd: repository, gitignore: true, globalGitignore: true});
		assert.deepStrictEqual(result.sort(), expected);
	});
}

test('globalGitignore option - onlyFiles false does not return globally ignored directories', async t => {
	const {configFile} = createGlobalGitignoreConfig('logs/\n');
	setGitConfigGlobal(t, configFile);
	const projectDirectory = temporaryDirectory();
	writeFile(path.join(projectDirectory, 'index.js'));
	writeFile(path.join(projectDirectory, 'logs', 'important.log'));

	const result = await runGlobby('**/*', {cwd: projectDirectory, globalGitignore: true, onlyFiles: false});
	assert.deepStrictEqual(result.sort(), ['index.js']);
});

test('globalGitignore option - globby and globbyStream with onlyFiles false do not use statSync of the provided fs', async t => {
	const {configFile} = createGlobalGitignoreConfig('logs/\n');
	setGitConfigGlobal(t, configFile);
	const projectDirectory = temporaryDirectory();
	const fsImplementation = createContextAwareFs();
	fsImplementation.statSync = function () {
		throw new Error('sync stat should not be used');
	};

	writeFile(path.join(projectDirectory, 'index.js'));
	writeFile(path.join(projectDirectory, 'logs', 'important.log'));

	const options = {
		cwd: projectDirectory,
		fs: fsImplementation,
		globalGitignore: true,
		onlyFiles: false,
	};
	assert.deepStrictEqual(await globby('**/*', options), ['index.js']);
	assert.deepStrictEqual(await globbyStream('**/*', options).toArray(), ['index.js']);
});

test('globalGitignore option - globbyStream keeps root-anchored patterns anchored to the git root when the provided fs has no statSync', async t => {
	const repository = createTemporaryGitRepository();
	const subdirectory = path.join(repository, 'sub');
	const {configFile} = createGlobalGitignoreConfig('/build\n');
	const fsImplementation = createContextAwareFs();
	setGitConfigGlobal(t, configFile);
	fsImplementation.statSync = undefined;

	writeFile(path.join(repository, 'build', 'output.js'));
	writeFile(path.join(subdirectory, 'build', 'output.js'));
	writeFile(path.join(subdirectory, 'index.js'));

	const result = await globbyStream('**/*', {cwd: subdirectory, fs: fsImplementation, globalGitignore: true}).toArray();
	assert.deepStrictEqual(result.sort(), ['build/output.js', 'index.js']);
});

test('globalGitignore option - globbySync requires statSync when a custom fs is provided', t => {
	const repository = createTemporaryGitRepository();
	const subdirectory = path.join(repository, 'sub');
	const {configFile} = createGlobalGitignoreConfig('/build\n');
	const fsImplementation = createContextAwareFs();
	setGitConfigGlobal(t, configFile);
	fsImplementation.statSync = undefined;
	writeFile(path.join(subdirectory, 'index.js'));

	assert.throws(() => {
		globbySync('**/*', {cwd: subdirectory, fs: fsImplementation, globalGitignore: true});
	}, {message: 'The `globalGitignore` option in `globbySync()` requires `fs.statSync` when a custom `fs` is provided.'});
});

// The global ignore file is read through a matcher of its own, which the predicates have no way to weigh against the rules of the files they did find, so the option is not part of what they read. A caller who passed it was handed an answer that did not know the file existed, and is now told instead.
test('the predicate functions say that they do not read the global ignore file', async t => {
	const {configFile} = createGlobalGitignoreConfig('*.log\n');
	setGitConfigGlobal(t, configFile);
	const projectDirectory = temporaryDirectory();
	writeFile(path.join(projectDirectory, 'keep.js'));
	writeFile(path.join(projectDirectory, 'drop.log'));

	const message = 'The `globalGitignore` option is not read by the predicate functions. Use `globby()` or `globbySync()` for it';
	assert.throws(() => isGitIgnoredSync({globalGitignore: true}), {name: 'TypeError', message});
	await assert.rejects(isGitIgnored({globalGitignore: true}), {name: 'TypeError', message});
	assert.throws(() => isIgnoredByIgnoreFilesSync('**/.gitignore', {globalGitignore: true}), {name: 'TypeError', message});
	await assert.rejects(isIgnoredByIgnoreFiles('**/.gitignore', {globalGitignore: true}), {name: 'TypeError', message});

	// The glob functions do read it, which is where the option belongs.
	assert.deepStrictEqual(await runGlobby('*', {cwd: projectDirectory, globalGitignore: true}), ['keep.js']);
});
