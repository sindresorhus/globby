import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {globby, globbyStream} from '../index.js';
import {runGlobby, setEnvironmentVariables, writeFile} from './_utilities.js';

const createFixture = (t, {globalIgnore = '', ignoreFiles = {}, files = [], subdirectory = ''} = {}) => {
	fs.mkdirSync('.ai-temporary', {recursive: true});
	const directory = fs.mkdtempSync(path.resolve('.ai-temporary/ignore-precedence-'));
	t.after(() => {
		fs.rmSync(directory, {recursive: true, force: true});
	});

	const repository = path.join(directory, 'repository');
	const home = path.join(directory, 'home');
	const configFile = path.join(home, 'config');
	const globalIgnorePath = path.join(home, 'ignore');
	writeFile(globalIgnorePath, globalIgnore);
	writeFile(configFile, `[core]\n\texcludesfile = ${JSON.stringify(globalIgnorePath)}\n`);
	setEnvironmentVariables(t, {
		HOME: home,
		XDG_CONFIG_HOME: home,
		GIT_CONFIG_GLOBAL: configFile,
		GIT_CONFIG_NOSYSTEM: '1',
		GIT_DIR: undefined,
		GIT_WORK_TREE: undefined,
	});
	fs.mkdirSync(path.join(repository, subdirectory), {recursive: true});
	execFileSync('git', ['init', '--quiet'], {cwd: repository});

	for (const [file, content] of Object.entries(ignoreFiles)) {
		writeFile(path.join(repository, file), content);
	}

	for (const file of files) {
		writeFile(path.join(repository, file));
	}

	return {
		directory, repository, cwd: path.join(repository, subdirectory), globalIgnorePath,
	};
};

const gitFiles = cwd => execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {cwd, encoding: 'utf8'})
	.split('\0')
	.filter(file => file.endsWith('.txt'))
	.sort();

const assertMatchesGit = async (fixture, options = {}) => {
	const expected = gitFiles(fixture.cwd);
	const actual = await runGlobby('**/*.txt', {
		cwd: fixture.cwd, gitignore: true, globalGitignore: true, dot: true, ...options,
	});
	assert.deepStrictEqual(actual.sort(), expected);
	return actual;
};

test('a repository directory negation restores all descendants excluded by the global file', async t => {
	const fixture = createFixture(t, {
		globalIgnore: '/build/\n',
		ignoreFiles: {'.gitignore': '!/build/\n'},
		files: ['keep.txt', 'build/direct.txt', 'build/deep/nested.txt'],
	});

	assert.deepStrictEqual(gitFiles(fixture.cwd), ['build/deep/nested.txt', 'build/direct.txt', 'keep.txt']);
	await assertMatchesGit(fixture);
});

test('re-including a globally ignored directory preserves global file exclusions within it', async t => {
	const fixture = createFixture(t, {
		globalIgnore: '/build/\nblocked.txt\n',
		ignoreFiles: {'.gitignore': '!/build/\n'},
		files: ['keep.txt', 'blocked.txt', 'build/keep.txt', 'build/blocked.txt', 'build/deep/keep.txt'],
	});

	assert.deepStrictEqual(gitFiles(fixture.cwd), ['build/deep/keep.txt', 'build/keep.txt', 'keep.txt']);
	await assertMatchesGit(fixture);
});

test('a nested ignore file can re-include a directory excluded by an anchored global rule', async t => {
	const fixture = createFixture(t, {
		globalIgnore: '/src/build/\n',
		ignoreFiles: {'src/.gitignore': '!/build/\n'},
		files: ['keep.txt', 'src/build/direct.txt', 'src/build/deep/nested.txt', 'other/build/keep.txt'],
	});

	assert.deepStrictEqual(gitFiles(fixture.cwd), ['keep.txt', 'other/build/keep.txt', 'src/build/deep/nested.txt', 'src/build/direct.txt']);
	await assertMatchesGit(fixture);
});

test('a re-included directory still applies its own nested ignore files', async t => {
	const fixture = createFixture(t, {
		globalIgnore: 'build/\n',
		ignoreFiles: {
			'.gitignore': '!build/\n',
			'build/.gitignore': 'drop.txt\ndeep/\n',
			'build/deep/.gitignore': '!keep.txt\n',
		},
		files: ['keep.txt', 'build/keep.txt', 'build/drop.txt', 'build/deep/keep.txt'],
	});

	assert.deepStrictEqual(gitFiles(fixture.cwd), ['build/keep.txt', 'keep.txt']);
	await assertMatchesGit(fixture);
});

test('a deeper local rule can exclude a directory restored by an ancestor negation', async t => {
	const fixture = createFixture(t, {
		globalIgnore: 'cache/\n',
		ignoreFiles: {
			'.gitignore': '!cache/\n',
			'src/.gitignore': '/cache/\n',
		},
		files: ['cache/keep.txt', 'src/cache/drop.txt', 'other/cache/keep.txt', 'src/keep.txt'],
	});

	assert.deepStrictEqual(gitFiles(fixture.cwd), ['cache/keep.txt', 'other/cache/keep.txt', 'src/keep.txt']);
	await assertMatchesGit(fixture);
});

test('a negation for a sibling directory does not restore a globally excluded directory', async t => {
	const fixture = createFixture(t, {
		globalIgnore: '/build/\n',
		ignoreFiles: {'.gitignore': '!/src/build/\n'},
		files: ['build/drop.txt', 'src/build/keep.txt', 'keep.txt'],
	});

	assert.deepStrictEqual(gitFiles(fixture.cwd), ['keep.txt', 'src/build/keep.txt']);
	await assertMatchesGit(fixture);
});

test('global root anchors and local anchors retain different scopes below the repository root', async t => {
	const fixture = createFixture(t, {
		globalIgnore: '/root-only.txt\n/src/generated/\n',
		ignoreFiles: {'src/.gitignore': '!/generated/\n/local-only.txt\n'},
		files: ['root-only.txt', 'src/root-only.txt', 'src/local-only.txt', 'src/generated/keep.txt', 'src/deep/local-only.txt'],
		subdirectory: 'src',
	});

	assert.deepStrictEqual(gitFiles(fixture.cwd), ['deep/local-only.txt', 'generated/keep.txt', 'root-only.txt']);
	await assertMatchesGit(fixture);
});

test('a parent ignore file explicitly selected from a subdirectory overrides global rules', async t => {
	const fixture = createFixture(t, {
		globalIgnore: '/src/cache/\n/root-only.txt\n',
		ignoreFiles: {'.gitignore': '!/src/cache/\n/src/drop.txt\n'},
		files: ['root-only.txt', 'src/root-only.txt', 'src/cache/keep.txt', 'src/drop.txt', 'src/deep/drop.txt'],
		subdirectory: 'src',
	});

	await assertMatchesGit(fixture, {gitignore: false, ignoreFiles: '../.gitignore'});
});

test('a custom ignore file outside the repository does not move the anchor of global rules', async t => {
	const fixture = createFixture(t, {
		globalIgnore: '/src/generated/\n/root-only.txt\n',
		files: ['root-only.txt', 'src/root-only.txt', 'src/generated/keep.txt', 'src/keep.txt'],
		subdirectory: 'src',
	});
	writeFile(path.join(fixture.directory, '.projectignore'), '!/repository/src/generated/\n');

	const result = await runGlobby('**/*.txt', {
		cwd: fixture.cwd,
		globalGitignore: true,
		ignoreFiles: '../../.projectignore',
	});
	assert.deepStrictEqual(result.sort(), ['generated/keep.txt', 'keep.txt', 'root-only.txt']);
});

test('literal pattern characters in an ignore-file directory preserve global and local precedence', async t => {
	const fixture = createFixture(t, {
		globalIgnore: String.raw`/\[scope\]/build/` + '\n',
		ignoreFiles: {'[scope]/.gitignore': '!/build/\n'},
		files: ['[scope]/build/keep.txt', '[scope]/build/deep/keep.txt', 's/build/keep.txt', 'keep.txt'],
	});

	await assertMatchesGit(fixture);
});

test('an escaped literal name can be restored without restoring a wildcard lookalike', async t => {
	const fixture = createFixture(t, {
		globalIgnore: String.raw`/\[cache\]/` + '\n/c/\n',
		ignoreFiles: {'.gitignore': String.raw`!/\[cache\]/` + '\n'},
		files: ['[cache]/keep.txt', '[cache]/deep/keep.txt', 'c/drop.txt', 'keep.txt'],
	});

	assert.deepStrictEqual(gitFiles(fixture.cwd), ['[cache]/deep/keep.txt', '[cache]/keep.txt', 'keep.txt']);
	await assertMatchesGit(fixture);
});

test('global rules keep repository-root scope when their file is physically inside a nested directory', async t => {
	const fixture = createFixture(t, {
		globalIgnore: '/build/\n',
		ignoreFiles: {'.gitignore': '!/build/\n'},
		files: ['build/keep.txt', 'src/build/keep.txt', 'keep.txt'],
	});
	const nestedGlobalIgnore = path.join(fixture.repository, '.config/git/ignore');
	writeFile(nestedGlobalIgnore, fs.readFileSync(fixture.globalIgnorePath, 'utf8'));
	writeFile(path.join(fixture.directory, 'home/config'), `[core]\n\texcludesfile = ${JSON.stringify(nestedGlobalIgnore)}\n`);

	await assertMatchesGit(fixture);
});

test('disabling local ignore discovery leaves the global exclusion authoritative', async t => {
	const fixture = createFixture(t, {
		globalIgnore: '/build/\n',
		ignoreFiles: {'.gitignore': '!/build/\n'},
		files: ['build/drop.txt', 'keep.txt', 'src/build/keep.txt'],
	});

	const result = await runGlobby('**/*.txt', {cwd: fixture.cwd, globalGitignore: true});
	assert.deepStrictEqual(result.sort(), ['keep.txt', 'src/build/keep.txt']);
});

test('an empty local ignore file does not erase global file exclusions', async t => {
	const fixture = createFixture(t, {
		globalIgnore: '*.txt\n!keep.txt\n',
		ignoreFiles: {'.gitignore': '# No local rules.\n'},
		files: ['keep.txt', 'drop.txt', 'src/keep.txt', 'src/drop.txt'],
	});

	assert.deepStrictEqual(gitFiles(fixture.cwd), ['keep.txt', 'src/keep.txt']);
	await assertMatchesGit(fixture);
});

test('empty global and local sources do not perform per-result directory checks', async t => {
	const fixture = createFixture(t, {
		ignoreFiles: {'.gitignore': '# No rules.\n'},
		files: ['keep.txt', 'src/keep.txt'],
	});
	let checks = 0;
	const options = {
		cwd: fixture.cwd,
		gitignore: true,
		globalGitignore: true,
		fs: {
			promises: {
				stat: fs.promises.stat,
				async lstat(filePath) {
					if (filePath.endsWith('.txt')) {
						checks++;
					}

					return fs.promises.lstat(filePath);
				},
			},
		},
	};

	const result = await globby('**/*.txt', options);
	const streamResult = await globbyStream('**/*.txt', options).toArray();
	assert.deepStrictEqual(result.sort(), ['keep.txt', 'src/keep.txt']);
	assert.deepStrictEqual(streamResult.sort(), ['keep.txt', 'src/keep.txt']);
	assert.equal(checks, 0);
});

test('fresh searches observe both global changes and local changes to precedence', async t => {
	const fixture = createFixture(t, {
		globalIgnore: '/build/\n',
		ignoreFiles: {'.gitignore': '!/build/\n'},
		files: ['build/keep.txt', 'keep.txt'],
	});

	await assertMatchesGit(fixture);
	writeFile(path.join(fixture.repository, '.gitignore'), '');
	assert.deepStrictEqual(await assertMatchesGit(fixture), ['keep.txt']);
	writeFile(fixture.globalIgnorePath, '');
	assert.deepStrictEqual(await assertMatchesGit(fixture), ['build/keep.txt', 'keep.txt']);
});

test('restored directories retain marked object entries and directory metadata', async t => {
	const fixture = createFixture(t, {
		globalIgnore: '/build/\n',
		ignoreFiles: {'.gitignore': '!/build/\n'},
		files: ['build/direct.txt', 'build/deep/nested.txt', 'src/keep.txt'],
	});
	const result = await runGlobby(['build', 'src'], {
		cwd: fixture.cwd,
		gitignore: true,
		globalGitignore: true,
		onlyDirectories: true,
		markDirectories: true,
		objectMode: true,
	});

	assert.deepStrictEqual(result.map(entry => entry.path).sort(), ['build/', 'build/deep/', 'src/']);
	for (const entry of result) {
		assert.equal(entry.dirent.isDirectory(), true);
		assert.equal(entry.dirent.isFile(), false);
	}
});

test('stats entries below a symbolic-link cwd retain requested absolute paths after re-inclusion', async t => {
	const fixture = createFixture(t, {
		globalIgnore: '/src/build/\n',
		ignoreFiles: {'.gitignore': '!/src/build/\n'},
		files: ['src/build/keep.txt', 'src/keep.txt'],
	});
	const link = path.join(fixture.directory, 'linked-src');
	fs.symlinkSync(path.join(fixture.repository, 'src'), link);
	const result = await runGlobby('**/*.txt', {
		cwd: link,
		gitignore: true,
		globalGitignore: true,
		absolute: true,
		stats: true,
	});

	assert.deepStrictEqual(result.map(entry => entry.path).sort(), [path.join(link, 'build/keep.txt'), path.join(link, 'keep.txt')]);
	for (const entry of result) {
		assert.equal(entry.stats.isFile(), true);
		assert.equal(entry.dirent.isFile(), true);
	}
});

test('every search API combines global and local rules supplied by a custom filesystem', async t => {
	const fixture = createFixture(t, {
		ignoreFiles: {'.gitignore': ''},
		files: ['build/keep.txt', 'build/drop.txt', 'keep.txt'],
	});
	const localIgnorePath = path.join(fixture.repository, '.gitignore');
	const readFile = (filePath, read) => {
		if (filePath === fixture.globalIgnorePath) {
			return '/build/\ndrop.txt\n';
		}

		return filePath === localIgnorePath ? '!/build/\n' : read();
	};

	const fsImplementation = {
		...fs,
		readFileSync(filePath, ...arguments_) {
			return readFile(filePath, () => fs.readFileSync(filePath, ...arguments_));
		},
		promises: {
			...fs.promises,
			async readFile(filePath, ...arguments_) {
				return readFile(filePath, () => fs.promises.readFile(filePath, ...arguments_));
			},
		},
	};

	const result = await runGlobby('**/*.txt', {
		cwd: fixture.cwd, gitignore: true, globalGitignore: true, fs: fsImplementation,
	});
	assert.deepStrictEqual(result.sort(), ['build/keep.txt', 'keep.txt']);
});

test('global pruning does not exclude matches outside the repository reached through a parent pattern', async t => {
	const fixture = createFixture(t, {
		globalIgnore: 'build/\n',
		files: ['build/drop.txt', 'keep.txt'],
	});
	writeFile(path.join(fixture.directory, 'other/build/keep.txt'));

	const result = await runGlobby('../other/**/*.txt', {
		cwd: fixture.cwd,
		gitignore: true,
		globalGitignore: true,
		dot: true,
	});
	assert.deepStrictEqual(result, ['../other/build/keep.txt']);
});
