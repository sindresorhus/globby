import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import test from 'node:test';
import {
	isGitIgnored,
	isGitIgnoredSync,
	isIgnoredByIgnoreFiles,
	isIgnoredByIgnoreFilesSync,
} from '../index.js';
import {createTemporaryGitRepository, runGlobby, writeFile} from './_utilities.js';

const createFixture = (testContext, rules, child = 'ignored') => {
	const root = createTemporaryGitRepository();
	testContext.after(() => {
		fs.rmSync(root, {recursive: true, force: true});
	});
	writeFile(path.join(root, '.gitignore'), rules);
	writeFile(path.join(root, child, 'child.js'));
	writeFile(path.join(root, 'sibling', 'keep.js'));
	return {root, cwd: path.join(root, child)};
};

for (const {name, rules, child, kept} of [
	{name: 'a directory-only rule', rules: 'ignored/\n'},
	{name: 'an anchored rule', rules: '/ignored\n'},
	{name: 'a wildcard rule', rules: '/ign*/\n'},
	{name: 'a rule that ignores a parent of the cwd', rules: '/ignored/\n', child: 'ignored/deeper/nested'},
	{name: 'a rule in another directory', rules: '/sibling/ignored/\n', kept: true},
	{name: 'a negation for the cwd', rules: 'ignored/\n!/ignored/\n', kept: true},
]) {
	test(`an explicit cwd match respects ${name}`, async t => {
		const {cwd} = createFixture(t, rules, child);
		const result = await runGlobby('.', {cwd, gitignore: true, onlyDirectories: true});
		assert.deepStrictEqual(result, kept ? ['.'] : []);
	});
}

for (const {name, pattern, options} of [
	{name: 'a trailing separator', pattern: './', options: {onlyFiles: false, markDirectories: true}},
	{name: 'directory expansion disabled', pattern: '.', options: {onlyFiles: false, expandDirectories: false}},
	{name: 'absolute output', pattern: '.', options: {onlyDirectories: true, absolute: true}},
	{name: 'object output', pattern: '.', options: {objectMode: true, onlyDirectories: true}},
	{name: 'stat output', pattern: './', options: {stats: true, onlyFiles: false}},
	{name: 'finite depth', pattern: '.', options: {deep: 0, onlyDirectories: true}},
]) {
	test(`an ignored cwd is excluded with ${name}`, async t => {
		const {cwd} = createFixture(t, 'ignored/\n');
		assert.deepStrictEqual(await runGlobby(pattern, {cwd, gitignore: true, ...options}), []);
	});
}

test('excluding the cwd preserves a sibling directory in the same search', async t => {
	const {cwd} = createFixture(t, 'ignored/\n');
	assert.deepStrictEqual(await runGlobby(['.', '../sibling'], {
		cwd, gitignore: true, onlyDirectories: true, markDirectories: true,
	}), ['../sibling/']);
});

test('a negation in the ignored cwd cannot re-include the cwd or its contents', async t => {
	const {cwd} = createFixture(t, 'ignored/\n');
	writeFile(path.join(cwd, '.gitignore'), '!./\n!child.js\n');
	assert.deepStrictEqual(await runGlobby('.', {cwd, gitignore: true, onlyFiles: false}), []);
});

test('a rule that ignores every directory keeps the repository root', async t => {
	const {root} = createFixture(t, '**/\n');
	const options = {cwd: root, gitignore: true, onlyDirectories: true};
	assert.deepStrictEqual(await runGlobby('.', options), ['.']);
	assert.equal((await isGitIgnored(options))('./'), false);
	assert.equal(isGitIgnoredSync(options)('./'), false);
});

test('rules in the cwd do not exclude the cwd itself', async t => {
	const {cwd} = createFixture(t, '');
	writeFile(path.join(cwd, '.gitignore'), '*\n');
	assert.deepStrictEqual(await runGlobby('.', {cwd, gitignore: true, onlyFiles: false}), ['.']);
});

test('the cwd is returned when Git ignore filtering is disabled', async t => {
	const {cwd} = createFixture(t, 'ignored/\n');
	assert.deepStrictEqual(await runGlobby('.', {cwd, onlyFiles: false}), ['.', 'child.js']);
});

test('an ignore file above the cwd can exclude it in a custom ignore search', async t => {
	const {root, cwd} = createFixture(t, '');
	writeFile(path.join(root, '.customignore'), 'ignored/\n');
	const options = {cwd, onlyDirectories: true, ignoreFiles: '../.customignore'};
	assert.deepStrictEqual(await runGlobby('.', options), []);
	assert.equal((await isIgnoredByIgnoreFiles('../.customignore', {cwd}))('./'), true);
	assert.equal(isIgnoredByIgnoreFilesSync('../.customignore', {cwd})('./'), true);
});

for (const [name, createPredicate] of [['async', isGitIgnored], ['sync', isGitIgnoredSync]]) {
	test(`${name} predicate accepts relative, absolute, and URL directory spellings of an ignored cwd`, async t => {
		const {cwd} = createFixture(t, 'ignored/\n');
		const predicate = await createPredicate({cwd: pathToFileURL(cwd)});
		assert.equal(predicate('./'), true);
		assert.equal(predicate(cwd + path.sep), true);
		assert.equal(predicate(pathToFileURL(cwd + path.sep)), true);
		assert.equal(predicate('.'), false);
		assert.equal(predicate(cwd), false);
		assert.equal(predicate(''), false);
	});
}

test('the ignored cwd result agrees with Git when queried from inside the directory', async t => {
	const {root, cwd} = createFixture(t, 'ignored/\n');
	execFileSync('git', ['init', '--quiet'], {cwd: root});
	const ignored = execFileSync('git', ['check-ignore', '--', '.'], {cwd, encoding: 'utf8'}).trim();
	assert.equal(ignored, '.');
	assert.deepStrictEqual(await runGlobby('.', {cwd, gitignore: true, onlyDirectories: true}), []);
});

test('an ignored cwd reached through a symbolic link is excluded', {skip: path.sep !== '/'}, async t => {
	const {root, cwd} = createFixture(t, 'ignored/\n');
	const alias = path.join(root, 'alias');
	fs.symlinkSync(cwd, alias, 'dir');
	const options = {cwd: alias, gitignore: true, onlyDirectories: true};
	assert.deepStrictEqual(await runGlobby('.', options), []);
	assert.equal((await isGitIgnored(options))(alias + path.sep), true);
	assert.equal(isGitIgnoredSync(options)(alias + path.sep), true);
});
