import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
	convertPathToPattern,
	globby,
	globbySync,
	globbyStream,
	isGitIgnored,
	isGitIgnoredSync,
} from '../index.js';
import {runGlobby, writeFile} from './_utilities.js';

const createFixture = (t, files) => {
	fs.mkdirSync('.ai-temporary', {recursive: true});
	const cwd = fs.mkdtempSync(path.resolve('.ai-temporary/discovery-pruning-'));
	t.after(() => {
		fs.rmSync(cwd, {recursive: true, force: true});
	});
	fs.mkdirSync(path.join(cwd, '.git'));
	for (const [filePath, content] of Object.entries(files)) {
		writeFile(path.join(cwd, filePath), content);
	}

	return cwd;
};

const createRecordingFs = () => {
	const directories = [];
	const reads = new Map();
	const recordRead = filePath => {
		const absolutePath = path.resolve(filePath);
		reads.set(absolutePath, (reads.get(absolutePath) ?? 0) + 1);
	};

	return {
		directories,
		reads,
		fs: {
			...fs,
			promises: {
				...fs.promises,
				async readFile(filePath, ...arguments_) {
					recordRead(filePath);
					return fs.promises.readFile(filePath, ...arguments_);
				},
			},
			readdir(filePath, ...arguments_) {
				directories.push(path.resolve(filePath));
				fs.readdir(filePath, ...arguments_); // eslint-disable-line n/prefer-promises/fs
			},
			readdirSync(filePath, ...arguments_) {
				directories.push(path.resolve(filePath));
				return fs.readdirSync(filePath, ...arguments_);
			},
			readFileSync(filePath, ...arguments_) {
				recordRead(filePath);
				return fs.readFileSync(filePath, ...arguments_);
			},
		},
	};
};

test('case-insensitive globs keep a file link reached through a directory alias outside cwd', {skip: path.sep === '\\'}, async t => {
	const cwd = createFixture(t, {
		'.gitignore': 'build/\n',
		'build/data.tmp': '',
		'src/keep.js': '',
	});
	const outside = createFixture(t, {});
	fs.symlinkSync(path.join(cwd, 'build'), path.join(outside, 'alias'), 'dir');
	fs.symlinkSync(path.join(cwd, 'src/keep.js'), path.join(cwd, 'build/keep.js'), 'file');
	const result = await runGlobby(`${convertPathToPattern(outside)}/**/*.js`, {cwd, gitignore: true, caseSensitiveMatch: false});
	assert.deepStrictEqual(result, [path.join(outside, 'alias/keep.js')]);
});

for (const [name, createPredicate] of [['async', isGitIgnored], ['sync', isGitIgnoredSync]]) {
	test(`${name}: discovery never enumerates an ignored direct child`, async t => {
		const cwd = createFixture(t, {
			'.gitignore': 'build/\n',
			'build/deep/.gitignore': '!output.js\n',
			'build/deep/output.js': '',
			'keep.js': '',
		});
		const recording = createRecordingFs();
		const predicate = await createPredicate({cwd, fs: recording.fs});

		assert.equal(predicate('build/deep/output.js'), true);
		assert.equal(predicate('keep.js'), false);
		assert.ok(recording.directories.includes(cwd));
		assert.ok(recording.directories.every(directory => !directory.startsWith(path.join(cwd, 'build'))));
		assert.equal(recording.reads.get(path.join(cwd, 'build/deep/.gitignore')), undefined);
	});

	test(`${name}: a parent rule prunes a direct child of a nested cwd`, async t => {
		const repository = createFixture(t, {
			'.gitignore': '/packages/app/build/\n',
			'packages/app/build/deep/output.js': '',
			'packages/app/keep.js': '',
		});
		const cwd = path.join(repository, 'packages/app');
		const recording = createRecordingFs();
		const predicate = await createPredicate({cwd, fs: recording.fs});

		assert.equal(predicate('build/deep/output.js'), true);
		assert.equal(predicate('keep.js'), false);
		assert.ok(recording.directories.includes(cwd));
		assert.ok(recording.directories.every(directory => !directory.startsWith(path.join(cwd, 'build'))));
	});

	for (const negation of ['', '!keep.log\n']) {
		test(`${name}: discovery skips nested ignored trees with ${negation ? 'an unrelated negation' : 'no negation'}`, async t => {
			const cwd = createFixture(t, {
				'.gitignore': `build/\n${negation}`,
				'packages/app/build/deep/output.js': '',
				'packages/app/keep.js': '',
				'keep.log': '',
			});
			const recording = createRecordingFs();
			const predicate = await createPredicate({cwd, fs: recording.fs});

			assert.equal(predicate('packages/app/build/deep/output.js'), true);
			assert.equal(predicate('packages/app/keep.js'), false);
			assert.ok(recording.directories.includes(path.join(cwd, 'packages/app')));
			assert.ok(recording.directories.every(directory => !directory.startsWith(path.join(cwd, 'packages/app/build'))));
		});
	}
}

for (const [name, search] of [
	['async', globby],
	['sync', globbySync],
	['stream', (patterns, options) => globbyStream(patterns, options).toArray()],
]) {
	test(`${name}: case-insensitive globs skip ignored directories using Git case rules`, async t => {
		const cwd = createFixture(t, {
			'.git/config': '[core]\nignoreCase = false\n',
			'.gitignore': 'build/\n',
			'build/nested/drop.JS': '',
			'packages/BUILD/keep.JS': '',
			'root.JS': '',
		});
		const recording = createRecordingFs();
		const options = {
			cwd, gitignore: true, caseSensitiveMatch: false, stats: true, fs: recording.fs,
		};
		const result = await search('**/*.js', options);
		assert.deepStrictEqual(result.map(entry => entry.path).sort(), ['packages/BUILD/keep.JS', 'root.JS']);
		assert.ok(!recording.directories.includes(path.join(cwd, 'build')));
	});

	test(`${name}: fixed-depth globs read the relevant ignore files without walking deeper`, async t => {
		const cwd = createFixture(t, {
			'.gitignore': 'root-drop.js\n',
			'root-drop.js': '',
			'root-keep.js': '',
			'packages/app/.gitignore': 'drop.js\n',
			'packages/app/drop.js': '',
			'packages/app/keep.js': '',
			'unrelated/nested/deep/.gitignore': 'drop.js\n',
			'unrelated/nested/deep/drop.js': '',
			'unrelated/nested/deep/keep.js': '',
		});
		const recording = createRecordingFs();
		const options = {cwd, gitignore: true, fs: recording.fs};
		const result = await search(['*.js', 'packages/*/*.js'], options);
		assert.deepStrictEqual(result.sort(), ['packages/app/keep.js', 'root-keep.js']);
		assert.ok(!recording.directories.includes(path.join(cwd, 'unrelated/nested/deep')));

		assert.deepStrictEqual(await search('unrelated/**/*.js', options), ['unrelated/nested/deep/keep.js']);
	});

	test(`${name}: globs confined to known branches still read their ancestor and nested rules`, async t => {
		const repository = createFixture(t, {
			'.gitignore': 'parent-drop.js\n',
			'project/.gitignore': 'root-drop.js\n',
			'project/source/.gitignore': 'branch-drop.js\n',
			'project/source/lib/.gitignore': 'nested-drop.js\n',
			'project/source/lib/parent-drop.js': '',
			'project/source/lib/root-drop.js': '',
			'project/source/lib/branch-drop.js': '',
			'project/source/lib/nested-drop.js': '',
			'project/source/lib/keep.js': '',
			'project/other/.gitignore': 'drop.js\n',
			'project/other/deep/drop.js': '',
			'project/other/deep/keep.js': '',
			'project/unrelated/.gitignore': 'drop.js\n',
			'project/unrelated/deep/drop.js': '',
			'project/unrelated/deep/keep.js': '',
		});
		const cwd = path.join(repository, 'project');
		const recording = createRecordingFs();
		const options = {cwd, gitignore: true, fs: recording.fs};
		assert.deepStrictEqual(await search('source/**/*.js', options), ['source/lib/keep.js']);
		assert.ok(!recording.directories.includes(path.join(cwd, 'other')));
		assert.equal(recording.reads.get(path.join(cwd, 'other/.gitignore')), undefined);

		const expected = ['other/deep/keep.js', 'source/lib/keep.js'];
		const fromBothBranches = await search(['source/**/*.js', 'other/**/*.js'], options);
		assert.deepStrictEqual(fromBothBranches.sort(), expected);
		assert.ok(!recording.directories.includes(path.join(cwd, 'unrelated')));

		const fixedDepth = await search(['source/*/*.js', 'other/*/*.js'], options);
		assert.deepStrictEqual(fixedDepth.sort(), expected);
		assert.ok(!recording.directories.includes(path.join(cwd, 'unrelated')));
		assert.equal(recording.reads.get(path.join(cwd, 'unrelated/.gitignore')), undefined);

		const fromRoot = await search('./**/*.js', options);
		assert.deepStrictEqual(fromRoot.sort(), [...expected, 'unrelated/deep/keep.js']);
	});

	test(`${name}: a custom ignore source can rescue a directory before its nested rules are read`, async t => {
		const cwd = createFixture(t, {
			'.gitignore': 'build/\n',
			'.otherignore': '!build/\n',
			'build/.otherignore': '*.log\n',
			'build/drop.log': '',
			'build/keep.js': '',
			'keep.js': '',
		});
		const recording = createRecordingFs();
		const result = await search('**/*', {
			cwd, gitignore: true, ignoreFiles: '**/.otherignore', fs: recording.fs,
		});

		assert.deepStrictEqual(result.sort(), ['build/keep.js', 'keep.js']);
		assert.equal(recording.reads.get(path.join(cwd, '.gitignore')), 1);
		assert.equal(recording.reads.get(path.join(cwd, '.otherignore')), 1);
		assert.equal(recording.reads.get(path.join(cwd, 'build/.otherignore')), 1);
	});
}
