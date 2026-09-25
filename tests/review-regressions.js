/* eslint-disable n/prefer-promises/fs -- The fast-glob adapter takes callbacks for directory reads. */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {temporaryDirectory} from 'tempy';
import {
	globby,
	globbySync,
	globbyStream,
	convertPathToPattern,
	isGitIgnored,
	isGitIgnoredSync,
	isIgnoredByIgnoreFiles,
	isIgnoredByIgnoreFilesSync,
} from '../index.js';
import {globPaths} from '../paths.js';
import {runGlobby, setEnvironmentVariables} from './_utilities.js';

const write = (cwd, filePath, content = '') => {
	const destination = path.join(cwd, filePath);
	fs.mkdirSync(path.dirname(destination), {recursive: true});
	fs.writeFileSync(destination, content);
	return destination;
};

test('ignore filtering skips metadata when the entry type cannot change the result', async t => {
	const cwd = temporaryDirectory();
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	write(cwd, '.gitignore', '*.log\n!keep.log\n');
	write(cwd, 'drop.log');
	write(cwd, 'keep.log');
	write(cwd, 'src/keep.js');
	const lookups = [];
	const custom = {
		promises: {
			lstat(filePath) {
				lookups.push(filePath);
				return fs.promises.lstat(filePath);
			},
		},
		lstatSync(filePath) {
			lookups.push(filePath);
			return fs.lstatSync(filePath);
		},
	};

	const options = {cwd, gitignore: true, fs: custom};
	const mixedResults = await runGlobby('**/*', {...options, onlyFiles: false});
	assert.deepStrictEqual(mixedResults.sort(), ['keep.log', 'src', 'src/keep.js']);

	write(cwd, '.gitignore', '*.log\n!keep.log\nsrc/\n');
	assert.deepStrictEqual(await runGlobby('**/*', options), ['keep.log']);
	assert.deepStrictEqual(lookups.filter(filePath => ['keep.log', 'drop.log', 'src', 'keep.js'].includes(path.basename(filePath))), []);
});

test('custom ignore rules keep their case matching when Git rules are enabled', async t => {
	const cwd = temporaryDirectory();
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	setEnvironmentVariables(t, {GIT_CONFIG_GLOBAL: '', XDG_CONFIG_HOME: cwd});
	write(cwd, '.git/config', '[core]\n\tignoreCase = false\n');
	write(cwd, '.gitignore', '*.TMP\n');
	write(cwd, '.customignore', '*.LOG\n');
	write(cwd, 'drop.log');
	write(cwd, 'drop.TMP');
	write(cwd, 'keep.tmp');
	write(cwd, 'sub/.gitignore', '!restore.log\n');
	write(cwd, 'sub/restore.log');
	write(cwd, 'sub/drop.log');
	const options = {cwd, ignoreFiles: '.customignore'};
	const patterns = '**/*.{log,tmp,TMP}';
	const local = await runGlobby(patterns, {...options, gitignore: true});
	assert.deepStrictEqual(local.sort(), ['keep.tmp', 'sub/restore.log']);
	const global = await runGlobby(patterns, {...options, globalGitignore: true});
	assert.deepStrictEqual(global.sort(), ['drop.TMP', 'keep.tmp']);
});

test('a repository config include is read only if it is a regular file', async t => {
	const cwd = temporaryDirectory();
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	write(cwd, '.git/config', '[core]\n\tignoreCase = false\n[include]\n\tpath = metadata\n');
	const includedConfig = path.join(cwd, '.git/metadata');
	fs.mkdirSync(includedConfig);
	write(cwd, '.gitignore', '*.LOG\n');
	write(cwd, 'keep.log');
	const readPaths = [];
	const custom = {
		promises: {
			readFile(filePath, encoding) {
				readPaths.push(filePath);
				return fs.promises.readFile(filePath, encoding);
			},
		},
		readFileSync(filePath, encoding) {
			readPaths.push(filePath);
			return fs.readFileSync(filePath, encoding);
		},
	};
	assert.deepStrictEqual(await runGlobby('*.log', {cwd, gitignore: true, fs: custom}), ['keep.log']);
	assert.ok(!readPaths.includes(includedConfig));
});

test('a stat-only adapter can hide the native repository config', async t => {
	const cwd = fs.realpathSync(temporaryDirectory());
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	const config = write(cwd, '.git/config', '[core]\nignoreCase = false\n');
	write(cwd, '.gitignore', '*.LOG\n');
	write(cwd, 'app.log');
	const custom = {
		statSync(filePath) {
			if (filePath === config) {
				throw Object.assign(new Error('File not found'), {code: 'ENOENT'});
			}

			return fs.statSync(filePath);
		},
	};
	const options = {cwd, gitignore: true};
	assert.deepStrictEqual(await runGlobby('*.log', options), ['app.log']);
	assert.deepStrictEqual(await runGlobby('*.log', {...options, fs: custom}), []);
});

test('a directory symlink can exclude an explicit search within it', {skip: process.platform === 'win32'}, async t => {
	const cwd = temporaryDirectory();
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	write(cwd, 'target/file.js');
	fs.symlinkSync('target', path.join(cwd, 'link'));
	const options = {cwd, followSymbolicLinks: false};
	assert.deepStrictEqual(await runGlobby('link/*.js', options), ['link/file.js']);
	assert.deepStrictEqual(await runGlobby('link/*.js', {...options, ignore: 'link'}), []);
	assert.deepStrictEqual(await runGlobby(['link/*.js', '!link'], options), []);
});

test('an exclusion cannot hide ignore rules for results that remain in scope', async t => {
	const root = temporaryDirectory();
	t.after(() => fs.rmSync(root, {recursive: true, force: true}));
	write(root, 'packages/app/dist/.gitignore', 'drop.js\n');
	write(root, 'packages/app/dist/drop.js');
	write(root, 'packages/app/dist/keep.js');
	assert.deepStrictEqual(await runGlobby('packages/app/dist/*.js', {cwd: root, gitignore: true, ignore: 'packages/*/dist'}), ['packages/app/dist/keep.js']);
	assert.deepStrictEqual(await runGlobby('../*/app/dist/*.js', {cwd: path.join(root, 'packages'), gitignore: true, ignore: 'app/dist/**'}), ['../packages/app/dist/keep.js']);
	assert.deepStrictEqual(await runGlobby('packages/app/dist/./*.js', {cwd: root, gitignore: true, ignore: 'packages/**'}), ['packages/app/dist/keep.js']);
});

test('an absolute custom ignore file outside the current directory survives pruning', async () => {
	const root = temporaryDirectory();
	write(root, 'app/.gitignore', 'build/\n');
	const ignoreFiles = convertPathToPattern(write(root, 'vendor/build/.prettierignore', 'drop.js\n'));
	write(root, 'vendor/build/drop.js');
	const keep = write(root, 'vendor/build/keep.js');
	const directory = convertPathToPattern(path.join(root, 'vendor/build'));
	const actual = await runGlobby(`${directory}/*.js`, {cwd: path.join(root, 'app'), gitignore: true, ignoreFiles});
	assert.deepStrictEqual(actual, [keep.split(path.sep).join('/')]);
});

test('relative file patterns use the basename to decide whether to add an extension', async () => {
	const cwd = temporaryDirectory();
	write(cwd, 'images/icon.png');
	write(cwd, 'images/icon');
	assert.deepStrictEqual(await runGlobby('images', {cwd, expandDirectories: {files: ['./icon'], extensions: ['png']}}), ['images/icon.png']);
});

test('directory expansion applies extensions to hidden file patterns', async t => {
	const cwd = temporaryDirectory();
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	write(cwd, 'src/.settings.json');
	write(cwd, 'src/.notes.txt');
	write(cwd, 'src/config/.env');
	write(cwd, 'src/.gitignore');
	write(cwd, 'src/.config[dev]');
	const expandDirectories = {files: ['.*', '.gitignore', convertPathToPattern('.config[dev]')], extensions: ['json']};
	const files = await runGlobby('src', {cwd, expandDirectories});
	assert.deepStrictEqual(files.sort(), ['src/.config[dev]', 'src/.gitignore', 'src/.settings.json']);
});

test('custom ignore symlinks use the specified link policy when Git ignore files are enabled', {skip: process.platform === 'win32'}, async () => {
	const cwd = temporaryDirectory();
	write(cwd, 'rules', 'drop.js\n');
	write(cwd, 'git-rules', 'keep.js\n');
	write(cwd, 'drop.js');
	write(cwd, 'keep.js');
	fs.symlinkSync('rules', path.join(cwd, '.prettierignore'));
	fs.symlinkSync('git-rules', path.join(cwd, '.gitignore'));
	const options = {cwd, gitignore: true};
	await Promise.all([true, false].map(async followSymbolicLinks => {
		const searchOptions = {...options, followSymbolicLinks};
		const paths = await runGlobby('*.js', {...searchOptions, ignoreFiles: '.prettierignore'});
		assert.deepStrictEqual(paths.sort(), followSymbolicLinks ? ['keep.js'] : ['drop.js', 'keep.js']);
		assert.strictEqual((await isIgnoredByIgnoreFiles('.prettierignore', searchOptions))('drop.js'), followSymbolicLinks);
		assert.strictEqual(isIgnoredByIgnoreFilesSync('.prettierignore', searchOptions)('drop.js'), followSymbolicLinks);
	}));

	assert.deepStrictEqual(await runGlobby('*.js', {cwd, ignoreFiles: '.{gitignore,prettierignore}'}), ['keep.js']);
});

test('absolute ignore-file exclusions can use the spelling of a symlinked cwd', {skip: process.platform === 'win32'}, async () => {
	const root = temporaryDirectory();
	write(root, 'repo/.gitignore', 'drop.js\n');
	const cwd = path.join(root, 'alias');
	fs.symlinkSync('repo', cwd);
	const options = {cwd, ignore: [path.join(cwd, '.gitignore')]};
	assert.strictEqual((await isGitIgnored(options))('drop.js'), false);
	assert.strictEqual(isGitIgnoredSync(options)('drop.js'), false);
});

test('predicate discovery reports directory errors unless requested to suppress them', async () => {
	const cwd = temporaryDirectory();
	write(cwd, 'sub/.gitignore', 'drop.js\n');
	const denied = Object.assign(new Error('Cannot read directory'), {code: 'EACCES'});
	const custom = {
		readdir(directory, options, callback) {
			if (path.basename(directory) === 'sub') {
				callback(denied);
				return;
			}

			fs.readdir(directory, options, callback);
		},
		readdirSync(directory, options) {
			if (path.basename(directory) === 'sub') {
				throw denied;
			}

			return fs.readdirSync(directory, options);
		},
	};
	const options = {cwd, fs: custom};
	await assert.rejects(isGitIgnored(options), {code: 'EACCES'});
	assert.throws(() => isGitIgnoredSync(options), {code: 'EACCES'});
	assert.strictEqual((await isGitIgnored({...options, suppressErrors: true}))('sub/drop.js'), false);
	assert.strictEqual(isGitIgnoredSync({...options, suppressErrors: true})('sub/drop.js'), false);
});

test('globPaths reports errors inspecting symlink targets and retains dangling links', {skip: process.platform === 'win32'}, async () => {
	const cwd = temporaryDirectory();
	write(cwd, 'target/file.js');
	fs.symlinkSync('target', path.join(cwd, 'link'));
	fs.symlinkSync('missing', path.join(cwd, 'dangling'));
	const denied = Object.assign(new Error('Cannot access symlink target'), {code: 'EACCES'});
	const custom = {
		...fs,
		stat(filePath, callback) {
			if (path.basename(filePath) === 'link') {
				callback(denied);
				return;
			}

			fs.stat(filePath, callback);
		},
	};
	await assert.rejects(globPaths('**/*', {cwd, fs: custom}), {code: 'EACCES'});
	assert.deepStrictEqual(await globPaths('dang*', {cwd}), ['dangling']);
	assert.deepStrictEqual(await globPaths('dangling', {cwd, fs: {stat: fs.stat}}), ['dangling']);
	assert.deepStrictEqual(await globPaths('link*', {cwd, fs: custom, suppressErrors: true}), ['link']);
});

test('directory-only ignore rules keep symbolic links with a stat-only adapter', {skip: process.platform === 'win32'}, async t => {
	const cwd = temporaryDirectory();
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	write(cwd, 'target/file.js');
	write(cwd, '.gitignore', 'link.js/\n');
	fs.symlinkSync('target', path.join(cwd, 'link.js'));
	const options = {
		cwd, gitignore: true, onlyFiles: false, expandDirectories: false, fs: {statSync: fs.statSync},
	};
	assert.deepStrictEqual(await runGlobby('link.js', options), ['link.js']);
});

for (const method of ['lstat', 'statSync']) {
	test(`an exact async path can use a custom ${method} method`, async () => {
		const real = temporaryDirectory();
		write(real, 'file.js');
		const cwd = path.join(real, 'virtual');
		const actual = filePath => path.join(real, path.relative(cwd, filePath));
		const custom = {
			readdir(filePath, options, callback) {
				fs.readdir(actual(filePath), options, callback);
			},
			...(method === 'lstat'
				? {promises: {lstat: filePath => fs.promises.lstat(actual(filePath))}}
				: {statSync: filePath => fs.statSync(actual(filePath))}),
		};
		const options = {cwd, fs: custom};
		assert.deepStrictEqual(await globby('*.js', options), ['file.js']);
		assert.deepStrictEqual(await globby('file.js', options), ['file.js']);
		assert.deepStrictEqual(await globbyStream('file.js', options).toArray(), ['file.js']);
	});
}

test('an async adapter can use a regular file as a virtual directory', async () => {
	const source = temporaryDirectory();
	write(source, 'files/file.js');
	const cwd = write(source, 'archive.zip');
	const actual = filePath => path.join(source, 'files', path.relative(cwd, filePath));
	const custom = {
		readdir(filePath, options, callback) {
			fs.readdir(actual(filePath), options, callback);
		},
		promises: {
			stat: filePath => fs.promises.stat(actual(filePath)),
		},
	};
	const options = {cwd, fs: custom};
	assert.deepStrictEqual(await globby('*.js', options), ['file.js']);
	assert.deepStrictEqual(await globbyStream('*.js', options).toArray(), ['file.js']);
	assert.deepStrictEqual(await globPaths('*.js', options), ['file.js']);
});

test('async Git discovery resolves a virtual cwd through promises.realpath', async () => {
	const root = temporaryDirectory();
	const repository = path.join(root, 'repo');
	const target = path.join(repository, 'src');
	const cwd = path.join(root, 'virtual');
	write(root, 'repo/.gitignore', 'drop.js\n');
	write(root, 'repo/src/drop.js');
	fs.mkdirSync(path.join(repository, '.git'));
	const actual = filePath => filePath.replace(cwd, () => target);
	const custom = {
		readdir(filePath, options, callback) {
			fs.readdir(actual(filePath), options, callback);
		},
		promises: {
			realpath: filePath => fs.promises.realpath(actual(filePath)),
			lstat: filePath => fs.promises.lstat(actual(filePath)),
			stat: filePath => fs.promises.stat(actual(filePath)),
		},
	};
	const options = {cwd, fs: custom};
	assert.strictEqual((await isGitIgnored(options))('drop.js'), true);
	assert.deepStrictEqual(await globby('*.js', {...options, gitignore: true}), []);

	const nested = write(root, 'repo/src/nested/.gitignore', 'hidden.js\n');
	write(root, 'repo/src/nested/hidden.js');
	const pattern = `${convertPathToPattern(path.dirname(nested))}/*.js`;
	const shallow = {...options, gitignore: true, deep: 1};
	assert.deepStrictEqual(await globby(pattern, shallow), []);
	assert.deepStrictEqual(await globbyStream(pattern, shallow).toArray(), []);
});

test('Git character classes respect a case-sensitive repository', async () => {
	const cwd = temporaryDirectory();
	execFileSync('git', ['init', '-q'], {cwd});
	execFileSync('git', ['config', '--local', 'core.ignoreCase', 'false'], {cwd});
	write(cwd, '.gitignore', '[[:upper:][:punct:]]\n');
	write(cwd, 'a');
	write(cwd, 'B');
	write(cwd, '!');
	const options = {cwd, gitignore: true, ignore: ['**/.git', '**/.gitignore']};
	assert.deepStrictEqual(await runGlobby('*', options), ['a']);
	assert.deepStrictEqual(await runGlobby('*', {cwd, ignoreFiles: '.gitignore'}), ['a']);
	assert.strictEqual((await isGitIgnored({cwd}))('a'), false);
	assert.strictEqual(isGitIgnoredSync({cwd})('B'), true);
});

test('a POSIX absolute path with an extra leading slash is still unique', {skip: path.sep !== '/'}, async () => {
	const cwd = temporaryDirectory();
	const file = write(cwd, 'keep.js');
	const options = {cwd, expandDirectories: false};
	assert.deepStrictEqual(await globby([file, `/${file}`], options), [file]);
	assert.deepStrictEqual(globbySync([file, `/${file}`], options), [file]);
	const entries = await globbyStream([file, `/${file}`], options).toArray();
	assert.strictEqual(entries.length, 1);
});

test('shallow relative and absolute globs skip unrelated nested ignore files', async () => {
	const cwd = temporaryDirectory();
	const keep = write(cwd, 'keep.js');
	const nestedKeep = write(cwd, 'src/components/keep.js');
	write(cwd, 'src/components/drop.js');
	write(cwd, 'src/components/.gitignore', 'drop.js\n');
	const unreadable = write(cwd, 'unrelated/deeper/.gitignore', 'keep.js\n');
	const denied = Object.assign(new Error('Cannot read ignore file'), {code: 'EACCES'});
	const options = {
		cwd,
		deep: 1,
		gitignore: true,
		fs: {
			readFileSync(filePath, encoding) {
				if (path.relative(unreadable, filePath) === '') {
					throw denied;
				}

				return fs.readFileSync(filePath, encoding);
			},
		},
	};

	await Promise.all([
		['*.js', ['keep.js']],
		[`${convertPathToPattern(cwd)}/*.js`, [keep.split(path.sep).join('/')]],
		['src/components/*.js', ['src/components/keep.js']],
		[`${convertPathToPattern(path.dirname(nestedKeep))}/*.js`, [nestedKeep.split(path.sep).join('/')]],
	].map(async ([pattern, expected]) => {
		assert.deepStrictEqual(await runGlobby(pattern, options), expected);
	}));
});

test('disabling directory expansion also disables expansion of exclusions', async () => {
	const cwd = temporaryDirectory();
	write(cwd, 'build/main.js');
	write(cwd, 'build/drop.log');
	write(cwd, 'build/.gitignore', '*.log\n');
	const options = {cwd, expandDirectories: false, gitignore: true};
	assert.deepStrictEqual(await runGlobby('build/*', {...options, ignore: 'build'}), ['build/main.js']);
	assert.deepStrictEqual(await runGlobby(['build/*', '!build'], options), ['build/main.js']);
});

test('explicit exclusions still skip unreadable ignore files with expansion disabled', async () => {
	const cwd = temporaryDirectory();
	const keep = write(cwd, 'keep.js').split(path.sep).join('/');
	write(cwd, 'vendor/file.js');
	const unreadable = write(cwd, 'vendor/.gitignore', 'file.js\n');
	const options = {
		cwd,
		gitignore: true,
		expandDirectories: false,
		fs: {
			readFileSync(filePath, encoding) {
				if (path.relative(unreadable, filePath) === '') {
					throw Object.assign(new Error('Cannot read ignore file'), {code: 'EACCES'});
				}

				return fs.readFileSync(filePath, encoding);
			},
		},
	};

	assert.deepStrictEqual(await runGlobby('**/*.js', {...options, ignore: 'vendor'}), ['keep.js']);
	assert.deepStrictEqual(await runGlobby('*.js', {...options, ignore: 'vendor', globstar: false}), ['keep.js']);
	assert.deepStrictEqual(await runGlobby(['*.js', 'vendor/*.js'], {...options, ignore: 'vendor/**'}), ['keep.js']);
	const absoluteCwd = convertPathToPattern(cwd);
	assert.deepStrictEqual(await runGlobby(`${absoluteCwd}/**/*.js`, {...options, ignore: `${absoluteCwd}/vendor/**`}), [keep]);
	assert.deepStrictEqual(await runGlobby(`${absoluteCwd}/**/*.js`, {...options, ignore: `{${absoluteCwd}/vendor,${absoluteCwd}/cache}/**`}), [keep]);
});

test('a terminal globstar can match zero directories in a literal search base', async () => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'src'));
	await Promise.all(['src/**/', '**/src/**/'].map(async pattern => {
		const paths = await globPaths(pattern, {cwd});
		assert.deepStrictEqual(paths.map(file => path.resolve(cwd, file)), [path.join(cwd, 'src')]);
	}));
});

test('directory-only ignore rules use the adapter metadata for an overlaid entry', async () => {
	const root = temporaryDirectory();
	const cwd = path.join(root, 'disk');
	const virtual = path.join(root, 'virtual');
	write(cwd, 'build');
	write(virtual, 'build/file.js');
	write(virtual, 'keep.js');
	write(cwd, '.gitignore', 'build/\n');
	write(virtual, '.gitignore', 'build/\n');
	const actual = filePath => path.join(virtual, path.relative(cwd, filePath));
	const custom = {
		readdir(filePath, options, callback) {
			fs.readdir(actual(filePath), options, callback);
		},
		readdirSync(filePath, options) {
			return fs.readdirSync(actual(filePath), options);
		},
		statSync(filePath) {
			return fs.statSync(actual(filePath));
		},
	};
	const result = await runGlobby('*', {
		cwd, gitignore: true, onlyFiles: false, objectMode: true, fs: custom,
	});
	assert.deepStrictEqual(result.map(entry => entry.path), ['keep.js']);
});

test('native mixed results reuse directory marks without adding metadata reads for files', async t => {
	const cwd = temporaryDirectory();
	t.after(() => fs.rmSync(cwd, {recursive: true, force: true}));
	write(cwd, '.gitignore', 'scratch/\nalias/\n*.tmp\n!restored.tmp/\n');
	write(cwd, 'scratch/hidden.js');
	write(cwd, 'files/scratch');
	const regularFile = write(cwd, 'restored.tmp/keep.js');
	const keep = ['files', 'files/scratch', 'restored.tmp', 'restored.tmp/keep.js'];
	const marked = ['files/', 'files/scratch', 'restored.tmp/', 'restored.tmp/keep.js'];
	if (path.sep !== '\\') {
		fs.symlinkSync('restored.tmp', path.join(cwd, 'alias'), 'dir');
		keep.unshift('alias');
		marked.unshift('alias/');
	}

	const syncLstat = t.mock.method(fs, 'lstatSync');
	const promiseLstat = t.mock.method(fs.promises, 'lstat');
	const options = {cwd, gitignore: true, onlyFiles: false};
	const paths = await runGlobby('**/*', options);
	assert.deepStrictEqual(paths.sort(), keep);
	const entries = await runGlobby('**/*', {...options, markDirectories: true, objectMode: true});
	assert.deepStrictEqual(entries.map(entry => entry.path).sort(), marked);
	assert.ok([...syncLstat.mock.calls, ...promiseLstat.mock.calls].every(call => path.resolve(call.arguments[0]) !== regularFile));
});

test('absolute alternatives in braces stay outside the scope of local ignore rules', async () => {
	const root = temporaryDirectory();
	const cwd = path.join(root, 'app');
	write(cwd, '.gitignore', 'build/\n');
	write(cwd, 'main/local.js');
	const outside = write(root, 'vendor/build/outside.js');
	const vendor = convertPathToPattern(path.join(root, 'vendor'));
	const paths = await runGlobby(`{${vendor},main}/**/*`, {cwd, gitignore: true});
	assert.deepStrictEqual(new Set(paths), new Set([outside.split(path.sep).join('/'), 'main/local.js']));
});

test('absolute searches prune ignored subtrees only inside the cwd', async t => {
	const root = temporaryDirectory();
	t.after(() => fs.rmSync(root, {recursive: true, force: true}));
	const cwd = path.join(root, 'workspace');
	const sibling = path.join(root, 'workspace-other');
	write(cwd, '.gitignore', 'build\n');
	write(cwd, 'build/nested/drop.js');
	const keep = write(cwd, 'src/keep.js');
	const outside = write(sibling, 'build/nested/keep.js');
	const reads = [];
	const custom = {
		readdir(directory, options, callback) {
			reads.push(path.resolve(directory));
			fs.readdir(directory, options, callback);
		},
		readdirSync(directory, options) {
			reads.push(path.resolve(directory));
			return fs.readdirSync(directory, options);
		},
	};
	const patterns = [cwd, sibling].map(directory => `${convertPathToPattern(directory)}/**/*.js`);
	const files = await runGlobby(patterns, {cwd, gitignore: true, fs: custom});
	assert.deepStrictEqual(files.sort(), [keep, outside].map(file => file.split(path.sep).join('/')).sort());
	assert.ok(!reads.includes(path.join(cwd, 'build')));
});

test('absolute globs keep root files beside a rule that ignores every directory', async () => {
	const cwd = temporaryDirectory();
	write(cwd, '.gitignore', '**/\n');
	const keep = write(cwd, 'root.js').split(path.sep).join('/');
	write(cwd, 'src/drop.js');
	assert.deepStrictEqual(await runGlobby(`${convertPathToPattern(cwd)}/**/*.js`, {cwd, gitignore: true}), [keep]);
});

test('a relative result exclusion does not hide rules from an absolute search', async () => {
	const cwd = temporaryDirectory();
	write(cwd, 'dist/.gitignore', 'drop.js\n');
	write(cwd, 'dist/drop.js');
	const keep = write(cwd, 'dist/keep.js').split(path.sep).join('/');
	const dist = path.join(cwd, 'dist');
	assert.deepStrictEqual(await runGlobby(`${convertPathToPattern(dist)}/*.js`, {cwd, gitignore: true, ignore: 'dist'}), [keep]);
});

test('a globstar directory pattern with a trailing slash does not match regular files', async () => {
	const cwd = temporaryDirectory();
	write(cwd, 'project/config');
	write(cwd, 'other/config/keep.js');
	assert.deepStrictEqual(await runGlobby('**/config/', {cwd}), ['other/config/keep.js']);
	assert.deepStrictEqual(await runGlobby('**/*', {cwd, ignore: '**/config/'}), ['project/config']);
	assert.deepStrictEqual(await runGlobby(['**/*', '!**/config/'], {cwd}), ['project/config']);
	assert.deepStrictEqual(await runGlobby('**/config/', {cwd, globstar: false}), ['other/config/keep.js']);
});

test('repository case matching respects a local Git config include', async () => {
	const cwd = temporaryDirectory();
	write(cwd, '.git/config', '[core]\nrepositoryFormatVersion = 0\n[include]\npath = ../shared.config\n');
	write(cwd, 'shared.config', '[core]\nignoreCase = true\n');
	write(cwd, '.gitignore', '*.LOG\n');
	write(cwd, 'drop.log');
	assert.deepStrictEqual(await runGlobby('*.log', {cwd, gitignore: true}), []);
});

test('globstar directory expansion includes hidden directories with dotted names', async () => {
	const cwd = temporaryDirectory();
	write(cwd, '.config.local/entry.js');
	assert.deepStrictEqual(await runGlobby('**/.config.local', {cwd}), ['.config.local/entry.js']);
});
/* eslint-enable n/prefer-promises/fs */
