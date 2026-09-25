import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {temporaryDirectory} from 'tempy';
import {convertPathToPattern} from '../index.js';
import {runGlobby} from './_utilities.js';

// An absolute negation after an absolute positive names paths in the same place, so it must exclude them whatever the shape of either pattern, the cwd, or the options.

// A tree under a fresh temporary directory for the absolute negation tests below, which returns the directory as a pattern, so a path with glob characters in it is still read literally.
const createAbsoluteNegationFixture = (files = ['dist/keep.js', 'dist/other.js', 'dist/image.png', 'dist/sub/keep.js', 'dist/sub/other.js', 'src/a.js']) => {
	const directory = temporaryDirectory();

	for (const file of files) {
		fs.mkdirSync(path.dirname(path.join(directory, file)), {recursive: true});
		fs.writeFileSync(path.join(directory, file), '', 'utf8');
	}

	return {directory, root: convertPathToPattern(directory)};
};

const relativeTo = (directory, files) => files.map(file => path.relative(directory, file).split(path.sep).join('/')).sort();

test('absolute negation excludes from a directory the positive names without a glob', async () => {
	const {directory, root} = createAbsoluteNegationFixture();

	const result = await runGlobby([`${root}/dist`, `!${root}/dist/keep.js`]);

	assert.deepStrictEqual(relativeTo(directory, result), ['dist/image.png', 'dist/other.js', 'dist/sub/keep.js', 'dist/sub/other.js']);
});

for (const positiveDirectory of ['other/../src', 'src/.']) {
	test(`absolute negation shares the normalized static prefix of ${positiveDirectory}`, async t => {
		const {directory, root} = createAbsoluteNegationFixture(['src/drop.js', 'src/keep.js', 'other/.keep']);
		t.after(() => {
			fs.rmSync(directory, {recursive: true, force: true});
		});
		const result = await runGlobby([`${root}/${positiveDirectory}/*.js`, `!${root}/src/drop.js`]);
		assert.deepStrictEqual(relativeTo(directory, result), ['src/keep.js']);
	});
}

test('absolute negation excludes from a positive with a glob in the middle', async () => {
	const {directory, root} = createAbsoluteNegationFixture(['dist/a.js', 'src/a.js', 'test/a.js']);

	const result = await runGlobby([`${root}/*/a.js`, `!${root}/src/a.js`]);

	assert.deepStrictEqual(relativeTo(directory, result), ['dist/a.js', 'test/a.js']);
});

test('absolute negation with a glob excludes what the glob matches', async () => {
	const {directory, root} = createAbsoluteNegationFixture();

	const result = await runGlobby([`${root}/dist/**`, `!${root}/dist/*.png`]);

	assert.deepStrictEqual(relativeTo(directory, result), ['dist/keep.js', 'dist/other.js', 'dist/sub/keep.js', 'dist/sub/other.js']);
});

test('absolute negation rooted above the positive excludes below it', async () => {
	const {directory, root} = createAbsoluteNegationFixture();

	const result = await runGlobby([`${root}/dist/sub/**`, `!${root}/dist/**/keep.js`]);

	assert.deepStrictEqual(relativeTo(directory, result), ['dist/sub/other.js']);
});

test('absolute negation deep below the positive excludes the one file', async () => {
	const {directory, root} = createAbsoluteNegationFixture(['dist/a/b/c/keep.js', 'dist/a/b/c/other.js', 'dist/a/other.js']);

	const result = await runGlobby([`${root}/dist/**`, `!${root}/dist/a/b/c/keep.js`]);

	assert.deepStrictEqual(relativeTo(directory, result), ['dist/a/b/c/other.js', 'dist/a/other.js']);
});

test('absolute negation of a directory excludes the directory and what is inside it', async () => {
	const {directory, root} = createAbsoluteNegationFixture();

	const result = await runGlobby([`${root}/dist/**`, `!${root}/dist/sub`], {onlyFiles: false});

	assert.deepStrictEqual(relativeTo(directory, result), ['dist/image.png', 'dist/keep.js', 'dist/other.js']);
});

test('absolute negation of a directory with a trailing slash excludes it like one without', async () => {
	const {directory, root} = createAbsoluteNegationFixture();

	const result = await runGlobby([`${root}/dist/**`, `!${root}/dist/sub/`], {onlyFiles: false});

	assert.deepStrictEqual(relativeTo(directory, result), ['dist/image.png', 'dist/keep.js', 'dist/other.js']);
});

test('absolute negation of what is inside a directory excludes all of it', async () => {
	const {directory, root} = createAbsoluteNegationFixture();

	const result = await runGlobby([`${root}/dist/**`, `!${root}/dist/sub/**`]);

	assert.deepStrictEqual(relativeTo(directory, result), ['dist/image.png', 'dist/keep.js', 'dist/other.js']);
});

test('absolute negation applies only under its own root when there are two positives', async () => {
	const {directory, root} = createAbsoluteNegationFixture(['a/keep.js', 'a/other.js', 'b/keep.js', 'b/other.js']);

	const result = await runGlobby([`${root}/a/**`, `${root}/b/**`, `!${root}/b/keep.js`]);

	assert.deepStrictEqual(relativeTo(directory, result), ['a/keep.js', 'a/other.js', 'b/other.js']);
});

test('absolute negation before the positive excludes nothing from it', async () => {
	const {directory, root} = createAbsoluteNegationFixture(['dist/keep.js', 'dist/other.js']);

	const result = await runGlobby([`!${root}/dist/keep.js`, `${root}/dist/**`]);

	assert.deepStrictEqual(relativeTo(directory, result), ['dist/keep.js', 'dist/other.js']);
});

test('absolute negation under an unrelated root excludes nothing', async () => {
	const {directory, root} = createAbsoluteNegationFixture(['dist/keep.js', 'src/keep.js']);

	const result = await runGlobby([`${root}/dist/**`, `!${root}/src/**`]);

	assert.deepStrictEqual(relativeTo(directory, result), ['dist/keep.js']);
});

test('absolute negation excludes whatever the cwd is', async () => {
	const {directory, root} = createAbsoluteNegationFixture(['dist/keep.js', 'dist/other.js']);
	const elsewhere = temporaryDirectory();

	const result = await runGlobby([`${root}/dist/**`, `!${root}/dist/keep.js`], {cwd: elsewhere});

	assert.deepStrictEqual(relativeTo(directory, result), ['dist/other.js']);
});

test('absolute negation excludes under a root whose name has glob characters', async () => {
	const {directory, root} = createAbsoluteNegationFixture(['odd (1)/[x]/keep.js', 'odd (1)/[x]/other.js']);
	const oddRoot = `${root}/${convertPathToPattern('odd (1)/[x]')}`;

	const result = await runGlobby([`${oddRoot}/**`, `!${oddRoot}/keep.js`]);

	assert.deepStrictEqual(relativeTo(directory, result), ['odd (1)/[x]/other.js']);
});

test('absolute negation excludes a dot file with the dot option', async () => {
	const {directory, root} = createAbsoluteNegationFixture(['dist/.env', 'dist/.cache/data', 'dist/other.js']);

	const result = await runGlobby([`${root}/dist/**`, `!${root}/dist/.env`], {dot: true});

	assert.deepStrictEqual(relativeTo(directory, result), ['dist/.cache/data', 'dist/other.js']);
});

test('absolute negations of a literal and a glob both exclude', async () => {
	const {directory, root} = createAbsoluteNegationFixture();

	const result = await runGlobby([`${root}/dist/**`, `!${root}/dist/keep.js`, `!${root}/dist/sub/*.js`]);

	assert.deepStrictEqual(relativeTo(directory, result), ['dist/image.png', 'dist/other.js']);
});

test('absolute negation excludes with the gitignore option on', async () => {
	const {directory, root} = createAbsoluteNegationFixture(['dist/keep.js', 'dist/other.js', 'dist/debug.log']);
	fs.writeFileSync(path.join(directory, '.gitignore'), '*.log\n', 'utf8');

	const result = await runGlobby([`${root}/dist/**`, `!${root}/dist/keep.js`], {cwd: directory, gitignore: true});

	assert.deepStrictEqual(relativeTo(directory, result), ['dist/other.js']);
});

test('absolute negation excludes with the absolute option on', async () => {
	const {directory, root} = createAbsoluteNegationFixture(['dist/keep.js', 'dist/other.js']);

	const result = await runGlobby([`${root}/dist/**`, `!${root}/dist/keep.js`], {absolute: true});

	assert.deepStrictEqual(relativeTo(directory, result), ['dist/other.js']);
});

test('absolute negation excludes from a positive that names the root itself', async () => {
	const {directory, root} = createAbsoluteNegationFixture(['keep.js', 'other.js', 'sub/keep.js']);

	const result = await runGlobby([`${root}/**`, `!${root}/keep.js`, `!${root}/sub/**`]);

	assert.deepStrictEqual(relativeTo(directory, result), ['other.js']);
});
