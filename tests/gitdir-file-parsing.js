import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {temporaryDirectory} from 'tempy';
import {getGlobalGitignoreFile} from '../ignore.js';
import {
	assertGlobalGitignoreFile,
	setEmptyHomeDirectory,
	setGitConfigGlobal,
	writeFile,
	writeGitConfig,
	writeGlobalGitignore,
} from './_utilities.js';

// The global config only brings in the excludes file when the git directory globby resolves from the `.git` file is `expectedGitDirectory`.
const setUpConditionOnGitDirectory = (t, expectedGitDirectory) => {
	const directory = setEmptyHomeDirectory(t);

	const globalIgnorePath = writeGlobalGitignore(directory, 'X-ignore', '*.log\n');
	writeGitConfig(directory, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, 'inc');
	setGitConfigGlobal(t, writeGitConfig(directory, `[includeIf "gitdir:${expectedGitDirectory}"]\n\tpath = ${path.join(directory, 'inc')}\n`));
	return {filePath: globalIgnorePath, content: '*.log\n'};
};

// A `.git` file holds a real filesystem path, and those often contain spaces.
for (const gitDirectoryName of ['.real-git', path.join('My Folder', 'project', '.git')]) {
	test(`resolves the gitdir path ${gitDirectoryName} from a .git file`, async t => {
		const repository = temporaryDirectory();
		const gitDirectory = path.join(fs.realpathSync(repository), gitDirectoryName);
		writeFile(path.join(gitDirectory, 'HEAD'), 'ref: refs/heads/main\n');
		writeFile(path.join(repository, '.git'), `gitdir: ${gitDirectory}\n`);
		const expected = setUpConditionOnGitDirectory(t, gitDirectory);

		await assertGlobalGitignoreFile({cwd: repository}, expected);
	});
}

test('falls back to the .git file path when there is no usable gitdir line', async t => {
	const repository = fs.realpathSync(temporaryDirectory());
	const expected = setUpConditionOnGitDirectory(t, path.join(repository, '.git'));

	for (const content of ['gitdir:\n', 'gitdir:   \n', 'not a gitdir file\n', 'gitdir: /a\nsecond line\n']) {
		writeFile(path.join(repository, '.git'), content);
		// eslint-disable-next-line no-await-in-loop
		await assertGlobalGitignoreFile({cwd: repository}, expected);
	}
});

test('a .git file with pathological whitespace does not hang git-directory resolution', () => {
	const repository = temporaryDirectory();

	// A `.git` file is how worktrees and submodules point at the real git directory, and its content is whatever the repository ships. The previous pattern, /^gitdir:\s*(.+?)\s*$/i, let the leading and trailing \s* split the same run of whitespace, so a 3 KB file took over ten seconds to parse.
	const tabs = '\t'.repeat(1500);
	writeFile(path.join(repository, '.git'), `gitdir:${tabs}T${tabs}\n:`);

	const start = performance.now();
	getGlobalGitignoreFile({cwd: repository, fs: {...fs}, suppressErrors: true});
	const elapsed = performance.now() - start;

	assert.ok(elapsed < 1000, `took ${elapsed.toFixed(0)}ms`);
});
