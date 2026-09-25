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
} from '../index.js';

// A rule the matcher cannot build an expression for is one git matches nothing with, which is the same as dropping it. The check for that has to read the rule the way the search does: the matcher only builds the expression of a rule that negates when it is asked a question that needs it, so a check that asks one that does not reads nothing and lets the rule through, and the search then throws.
const withRule = (rule, check) => {
	const cwd = temporaryDirectory();
	fs.writeFileSync(path.join(cwd, '.gitignore'), `${rule}\n`);
	fs.writeFileSync(path.join(cwd, 'app.js'), '');
	fs.writeFileSync(path.join(cwd, 'a.js'), '');
	fs.mkdirSync(path.join(cwd, 'a'), {recursive: true});
	fs.writeFileSync(path.join(cwd, 'a', 'keep.js'), '');

	return check(cwd);
};

// A `*` followed by a bracket expression holding a separator cannot be built into an expression, in a rule that negates or in one that does not, so both are asked. Git matches nothing with either.
test('a rule the matcher cannot read is dropped, not thrown from', () => {
	for (const rule of ['!*[/', '!*[/a', '!*[/a/**/a/*', '*[/a/**/a/*', '!x*[/a/**/a/*']) {
		withRule(rule, cwd => {
			const expected = ['.gitignore', 'a.js', 'a/keep.js', 'app.js'];
			assert.deepStrictEqual(globbySync('**/*', {cwd, gitignore: true, dot: true}).sort(), expected, rule);
		});
	}
});

test('a rule the matcher cannot read is dropped, not thrown from, in the predicate', () => {
	for (const rule of ['!*[/', '!*[/a', '!*[/a/**/a/*', '*[/a/**/a/*']) {
		withRule(rule, cwd => {
			const isIgnored = isGitIgnoredSync({cwd});
			assert.strictEqual(isIgnored(path.join(cwd, 'app.js')), false, rule);
			assert.strictEqual(isIgnored(path.join(cwd, 'a', 'keep.js')), false, rule);
		});
	}
});

test('a rule the matcher cannot read is dropped, not thrown from, by the async and stream forms', async () => {
	for (const rule of ['!*[/', '!*[/a/**/a/*']) {
		// eslint-disable-next-line no-await-in-loop
		await withRule(rule, async cwd => {
			const options = {cwd, gitignore: true, dot: true};
			const expected = ['.gitignore', 'a.js', 'a/keep.js', 'app.js'];
			const fromGlobby = await globby('**/*', options);
			const fromStream = await globbyStream('**/*', options).toArray();
			assert.deepStrictEqual(fromGlobby.sort(), expected, rule);
			assert.deepStrictEqual(fromStream.sort(), expected, rule);
		});
	}
});

// A rule that is readable still decides what it names, so dropping the ones that are not leaves the rest of the file working.
test('a readable rule beside one that is not still applies', () => {
	withRule('!*[/a\n*.log\n', cwd => {
		fs.writeFileSync(path.join(cwd, 'drop.log'), '');
		assert.deepStrictEqual(globbySync('**/*', {cwd, gitignore: true, dot: true}).sort(), ['.gitignore', 'a.js', 'a/keep.js', 'app.js']);
	});
});

for (const rule of ['a//keep.js', 'a/./keep.js', String.raw`a\//keep.js`, '[[:unknown:]]app.js', '*[/']) {
	test(`an unreadable rule ${rule} leaves the next bracket rule intact`, async () => {
		await withRule(`${rule}\n[a]pp.js`, async cwd => {
			const options = {cwd, gitignore: true};
			const expected = ['a.js', 'a/keep.js'];
			const promiseResult = await globby('**/*.js', options);
			const streamResult = await globbyStream('**/*.js', options).toArray();
			assert.deepStrictEqual(globbySync('**/*.js', options).sort(), expected);
			assert.deepStrictEqual(promiseResult.sort(), expected);
			assert.deepStrictEqual(streamResult.sort(), expected);

			for (const isIgnored of [isGitIgnoredSync({cwd}), await isGitIgnored({cwd})]) {
				assert.equal(isIgnored('app.js'), true);
				assert.equal(isIgnored('a/keep.js'), false);
			}
		});
	});
}
