import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {temporaryDirectory} from 'tempy';
import {
	convertPathToPattern,
	globby,
	globbySync,
	isGitIgnored,
	isGitIgnoredSync,
} from '../index.js';
import {setGitConfigGlobal} from './_utilities.js';

// A path handed to a matcher is built from the cwd, and the rules it is matched against are read against the spelling of the base directory the matcher was given. A directory reached through a symbolic link is spelled two ways, and when those two disagree every path looks like it is outside the base, so the matcher re-bases it on its real path. A rule then decides what a symbolic link inside the tree matches by the name of the directory the link points at.
const createTree = ({gitignore, files, symlinks}) => {
	const cwd = temporaryDirectory();

	for (const [linkName, target] of Object.entries(symlinks)) {
		fs.symlinkSync(target, path.join(cwd, linkName), 'dir');
	}

	for (const file of files) {
		const fullPath = path.join(cwd, file);
		fs.mkdirSync(path.dirname(fullPath), {recursive: true});
		fs.writeFileSync(fullPath, '');
	}

	fs.writeFileSync(path.join(cwd, '.gitignore'), gitignore);
	return cwd;
};

// The same directory under a name that is a symbolic link, which is what a temporary directory on macOS already is: `/var/folders/...` and `/private/var/folders/...` are one directory, two spellings.
const linkTo = (directory, name = 'link-to-tree') => {
	const link = path.join(temporaryDirectory(), name);
	fs.symlinkSync(directory, link, 'dir');
	return link;
};

test('a rule does not name a symbolic link by the directory it points at', () => {
	const cwd = createTree({
		gitignore: 'a/\n',
		files: ['a/keep.js', 'a/drop.log', 'keep.js'],
		symlinks: {'a-link': 'a'},
	});

	const isIgnored = isGitIgnoredSync({cwd});
	assert.strictEqual(isIgnored(path.join(cwd, 'a', 'keep.js')), true, 'the rule names the directory');
	assert.strictEqual(isIgnored(path.join(cwd, 'a-link', 'keep.js')), false, 'the rule does not name the link');
	assert.strictEqual(isIgnored(path.join(cwd, 'a-link')), false, 'the rule does not name the link itself');
});

test('a rule does not name a symbolic link by the directory it points at, from a linked cwd', () => {
	const real = createTree({
		gitignore: 'a/\n',
		files: ['a/keep.js', 'a/drop.log', 'keep.js'],
		symlinks: {'a-link': 'a'},
	});
	const cwd = linkTo(real);

	const isIgnored = isGitIgnoredSync({cwd});
	assert.strictEqual(isIgnored(path.join(cwd, 'a', 'keep.js')), true, 'the rule names the directory');
	assert.strictEqual(isIgnored(path.join(cwd, 'a-link', 'keep.js')), false, 'the rule does not name the link');
});

test('a globstar rule does not name a symbolic link by the directory it points at', () => {
	for (const gitignore of ['a\n', 'a/**\n']) {
		const cwd = createTree({
			gitignore,
			files: ['a/keep.js', 'a/deep/keep.js', 'keep.js'],
			symlinks: {'a-link': 'a'},
		});

		const isIgnored = isGitIgnoredSync({cwd});
		assert.strictEqual(isIgnored(path.join(cwd, 'a', 'keep.js')), true, `${gitignore} names the directory`);
		assert.strictEqual(isIgnored(path.join(cwd, 'a-link', 'keep.js')), false, `${gitignore} does not name the link`);
	}
});

// The one directory, reached two ways, has to answer the same: the results are relative to the cwd, so a cwd reached through a symbolic link cannot change which files come back.
test('a cwd reached through a symbolic link answers as the directory itself does', async () => {
	const real = createTree({
		gitignore: 'a/\n*.log\n',
		files: ['a/keep.js', 'a/drop.log', 'a/deep/keep.js', 'keep.js', 'top.log', 'b/keep.js'],
		symlinks: {'a-link': 'a', 'keep-link.js': 'keep.js'},
	});
	const cwd = linkTo(real);

	const options = {gitignore: true, dot: true, followSymbolicLinks: true};
	const fromReal = globbySync('**/*', {...options, cwd: real}).sort();
	const fromLink = globbySync('**/*', {...options, cwd}).sort();
	const asyncFromLink = await globby('**/*', {...options, cwd});
	assert.deepStrictEqual(fromLink, fromReal);
	assert.deepStrictEqual(asyncFromLink.sort(), fromReal);
});

// A global ignore file is read the same way, with the root of the repository named by the directory behind a symbolic link while the paths are built from the name the caller used.
test('a global rule does not name a symbolic link by the directory it points at', t => {
	const real = createTree({
		gitignore: '',
		files: ['a/keep.js', 'a/drop.log', 'keep.js'],
		symlinks: {'a-link': 'a'},
	});
	execFileSync('git', ['init', '-q'], {cwd: real});

	const home = temporaryDirectory();
	fs.writeFileSync(path.join(home, 'excludes'), 'a/\n');
	fs.writeFileSync(path.join(home, '.gitconfig'), `[core]\n\texcludesfile = ${path.join(home, 'excludes')}\n`);

	setGitConfigGlobal(t, path.join(home, '.gitconfig'));

	const options = {
		gitignore: true,
		globalGitignore: true,
		dot: true,
		followSymbolicLinks: true,
	};
	// The repository was made here, so its own directory comes back with everything else in it.
	const withoutGitDirectory = files => files
		.filter(file => !file.startsWith('.git/'))
		.sort();
	const expected = ['.gitignore', 'a-link/drop.log', 'a-link/keep.js', 'keep.js'];
	assert.deepStrictEqual(withoutGitDirectory(globbySync('**/*', {...options, cwd: real})), expected);
	const linkedDirectory = linkTo(real);
	assert.deepStrictEqual(withoutGitDirectory(globbySync('**/*', {...options, cwd: linkedDirectory})), expected);
});

// A cwd that is a symbolic link to a directory below the repository root has no spelling of the root in the link's own tree, so a path in the link's spelling has to be read as the path behind the link before the rules of the repository are asked about it. It was read against the directory holding the link instead, and a negation in a nested ignore file named nothing.
test('a negation in a nested ignore file applies below a cwd that links into a repository', async () => {
	const repository = temporaryDirectory();
	execFileSync('git', ['init', '-q'], {cwd: repository});
	for (const [file, content] of Object.entries({
		'.gitignore': '*.log\n', 'sub/deep/.gitignore': '!keep.log\n', 'sub/deep/keep.log': '', 'sub/deep/other.log': '', 'sub/plain': '',
	})) {
		fs.mkdirSync(path.dirname(path.join(repository, file)), {recursive: true});
		fs.writeFileSync(path.join(repository, file), content);
	}

	const cwd = linkTo(path.join(repository, 'sub'));
	const expected = ['deep/keep.log', 'plain'];
	const files = await globby('**', {cwd, gitignore: true});
	assert.deepStrictEqual(files.sort(), expected);
	assert.deepStrictEqual(globbySync('**', {cwd, gitignore: true}).sort(), expected);

	const isIgnored = isGitIgnoredSync({cwd});
	assert.equal(isIgnored(path.join(cwd, 'deep/keep.log')), false);
	assert.equal(isIgnored('deep/keep.log'), false);
	assert.equal(isIgnored(path.join(cwd, 'deep/other.log')), true);
});

test('an ancestor exclusion through a linked cwd must name the actual ignore file', async t => {
	const directory = temporaryDirectory();
	t.after(() => {
		fs.rmSync(directory, {recursive: true, force: true});
	});
	const repository = path.join(directory, 'repository');
	const outside = path.join(directory, 'outside');
	fs.mkdirSync(path.join(repository, 'sub'), {recursive: true});
	fs.mkdirSync(path.join(repository, '.git'));
	fs.mkdirSync(outside);
	fs.writeFileSync(path.join(repository, '.gitignore'), '*.log\n');
	fs.writeFileSync(path.join(repository, 'sub/drop.log'), '');
	fs.writeFileSync(path.join(outside, '.gitignore'), '');
	const linkedSubdirectory = path.join(outside, 'linked-subdirectory');
	const linkedRepository = path.join(outside, 'linked-repository');
	fs.symlinkSync(path.join(repository, 'sub'), linkedSubdirectory, 'dir');
	fs.symlinkSync(repository, linkedRepository, 'dir');

	for (const {cwd, excluded, expected} of [
		{cwd: linkedSubdirectory, excluded: '../.gitignore', expected: false},
		{cwd: linkedSubdirectory, excluded: path.join(repository, '.gitignore'), expected: false},
		{cwd: path.join(linkedRepository, 'sub'), excluded: path.join(linkedRepository, '.gitignore'), expected: false},
		{cwd: linkedSubdirectory, excluded: path.join(outside, '.gitignore'), expected: true},
	]) {
		const options = {cwd, ignore: [convertPathToPattern(excluded)]};
		// eslint-disable-next-line no-await-in-loop
		const predicates = [isGitIgnoredSync(options), await isGitIgnored(options)];
		assert.deepStrictEqual(predicates.map(predicate => predicate('drop.log')), [expected, expected]);
	}
});

// With the repository itself reached through a symbolic link, a path outside the cwd but inside the repository is spelled through the link too. It is read as the same path in the repository, not through its real path, which a file that does not exist has none of and which names a symbolic link by its target.
test('a path beside the cwd in the spelling of a linked repository is read against the repository', async () => {
	const repository = temporaryDirectory();
	execFileSync('git', ['init', '-q'], {cwd: repository});
	for (const [file, content] of Object.entries({'.gitignore': '*.log\n', 'sub/keep.js': '', 'other/y.txt': ''})) {
		fs.mkdirSync(path.dirname(path.join(repository, file)), {recursive: true});
		fs.writeFileSync(path.join(repository, file), content);
	}

	fs.symlinkSync(path.join(repository, 'other', 'y.txt'), path.join(repository, 'other', 'link.log'));
	const cwd = path.join(linkTo(repository), 'sub');

	const files = await globby('../other/*', {cwd, gitignore: true});
	assert.deepStrictEqual(files, ['../other/y.txt']);
	assert.deepStrictEqual(globbySync('../other/*', {cwd, gitignore: true}), ['../other/y.txt']);

	const isIgnored = isGitIgnoredSync({cwd});
	assert.equal(isIgnored(path.join(cwd, '../other/missing.log')), true);
	assert.equal(isIgnored(path.join(cwd, '../other/link.log')), true);
});
