import {execFileSync} from 'node:child_process';
import process from 'node:process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import {temporaryDirectory} from 'tempy';
import {runGlobby} from './_utilities.js';

// Git is the oracle, with the system and global configuration neutralized so that only the rules written here decide anything.
const isolatedHome = temporaryDirectory();
const gitEnvironment = {
	...process.env,
	HOME: isolatedHome,
	XDG_CONFIG_HOME: isolatedHome,
	GIT_CONFIG_GLOBAL: '/dev/null',
	GIT_CONFIG_SYSTEM: '/dev/null',
};

const git = (arguments_, cwd) => execFileSync('git', arguments_, {cwd, encoding: 'utf8', env: gitEnvironment});

const isRelevantFile = file => !file.startsWith('.git/') && !file.endsWith('.gitignore');

// Declarative test format for simplicity
const runGitignoreTest = (title, {gitignore, files, directories = []}) => {
	test(title, async () => {
		const testDir = temporaryDirectory();

		for (const directory of directories) {
			fs.mkdirSync(path.join(testDir, directory), {recursive: true});
		}

		// Skip the entries that are directories
		const directorySet = new Set(directories);
		for (const file of files) {
			if (directorySet.has(file)) {
				continue;
			}

			const filePath = path.join(testDir, file);
			fs.mkdirSync(path.dirname(filePath), {recursive: true});
			fs.writeFileSync(filePath, '');
		}

		// Support multiple .gitignore files: {path: content}
		const ignoreFiles = typeof gitignore === 'string' ? {'.gitignore': gitignore} : gitignore;
		for (const [gitignorePath, content] of Object.entries(ignoreFiles)) {
			fs.writeFileSync(path.join(testDir, gitignorePath), content);
		}

		git(['init', '-q'], testDir);
		const gitFiles = git(['ls-files', '--others', '--exclude-standard', '-z'], testDir)
			.split('\0')
			.filter(file => file && isRelevantFile(file))
			.sort();

		// `dot: true` to match Git's behavior. `runGlobby` checks that the sync and stream forms agree with the async one.
		const globbyFiles = await runGlobby('**/*', {cwd: testDir, gitignore: true, dot: true});
		assert.deepStrictEqual(globbyFiles.filter(file => isRelevantFile(file)).sort(), gitFiles);
	});
};

// Basic patterns
runGitignoreTest('simple file extension pattern', {
	gitignore: '*.log',
	files: ['app.js', 'test.log', 'debug.log', 'src/index.js', 'src/error.log'],
});

runGitignoreTest('simple directory name', {
	gitignore: 'node_modules',
	files: ['index.js', 'node_modules/pkg/index.js', 'node_modules/pkg/lib/utils.js'],
});

runGitignoreTest('directory with trailing slash', {
	gitignore: 'build/',
	files: ['index.js', 'build/output.js', 'build/assets/style.css'],
});

runGitignoreTest('wildcard in filename', {
	gitignore: 'test-*.js',
	files: ['app.js', 'test-unit.js', 'test-integration.js', 'testing.js'],
});

runGitignoreTest('question mark wildcard', {
	gitignore: 'test?.js',
	files: ['test1.js', 'test2.js', 'testA.js', 'test12.js', 'test.js'],
});

runGitignoreTest('character class', {
	gitignore: 'test[0-9].js',
	files: ['test0.js', 'test5.js', 'test9.js', 'testA.js', 'test.js'],
});

// Note: Brace expansion is not standard gitignore - removing this test

// Anchored patterns
runGitignoreTest('leading slash anchors to root', {
	gitignore: '/build',
	files: ['build/output.js', 'src/build/temp.js', 'docs/build/index.html'],
});

runGitignoreTest('pattern with slash in middle', {
	gitignore: 'src/temp',
	files: ['src/temp', 'src/app.js', 'lib/temp', 'temp'],
});

// Patterns matching at any level
runGitignoreTest('pattern without slash matches recursively', {
	gitignore: 'temp',
	files: ['temp', 'src/temp', 'src/lib/temp', 'tests/fixtures/temp', 'app.js'],
});

runGitignoreTest('pattern with trailing slash only matches directories', {
	gitignore: 'temp/',
	files: ['temp/file.js', 'src/temp/data.js', 'app.js'],
	directories: ['temp', 'src/temp'],
});

// Double asterisk patterns
runGitignoreTest('double asterisk in middle', {
	gitignore: '**/temp/**',
	files: ['src/temp/file.js', 'lib/temp/data/info.json', 'temp/test.js', 'app.js'],
});

runGitignoreTest('double asterisk with extension', {
	gitignore: '**/*.log',
	files: ['app.log', 'src/debug.log', 'src/lib/error.log', 'index.js'],
});

// Negation patterns
runGitignoreTest('simple negation', {
	gitignore: '*.log\n!important.log',
	files: ['app.log', 'important.log', 'debug.log', 'index.js'],
});

runGitignoreTest('multiple negations', {
	gitignore: '*.log\n!important.log\n!debug.log',
	files: ['app.log', 'important.log', 'debug.log', 'error.log'],
});

runGitignoreTest('negation order matters', {
	gitignore: '*.log\n!important.log\nimportant-test.log',
	files: ['app.log', 'important.log', 'important-test.log'],
});

runGitignoreTest('negation with wildcard for directory', {
	gitignore: 'node_modules/*\n!node_modules/custom-pkg/',
	files: ['node_modules/react/index.js', 'node_modules/custom-pkg/index.js', 'node_modules/custom-pkg/lib/utils.js', 'index.js'],
});

runGitignoreTest('negation without wildcard does not re-include', {
	gitignore: 'node_modules\n!node_modules/custom-pkg',
	files: ['node_modules/react/index.js', 'node_modules/custom-pkg/index.js', 'index.js'],
});

runGitignoreTest('nested negations', {
	gitignore: 'build/*\n!build/assets/\nbuild/assets/*.cache',
	files: ['build/output.js', 'build/assets/style.css', 'build/assets/app.cache', 'build/cache/data.json'],
});

// Multiple .gitignore files
runGitignoreTest('subdirectory gitignore', {
	gitignore: {
		'.gitignore': '*.log',
		'src/.gitignore': '*.tmp',
	},
	files: ['app.log', 'index.js', 'src/test.tmp', 'src/app.js', 'src/debug.log'],
});

runGitignoreTest('subdirectory gitignore with negation', {
	gitignore: {
		'.gitignore': '*.log',
		'src/.gitignore': '!important.log',
	},
	files: ['app.log', 'src/test.log', 'src/important.log', 'src/app.js'],
});

runGitignoreTest('deeply nested gitignore files', {
	gitignore: {
		'.gitignore': '*.log',
		'src/.gitignore': '*.tmp',
		'src/lib/.gitignore': '*.cache',
	},
	files: ['app.log', 'src/test.tmp', 'src/app.js', 'src/lib/data.cache', 'src/lib/index.js'],
});

// Real-world scenarios
runGitignoreTest('typical node_modules ignore', {
	gitignore: 'node_modules/',
	files: ['index.js', 'package.json', 'node_modules/react/index.js', 'node_modules/react/lib/React.js', 'node_modules/lodash/index.js'],
});

runGitignoreTest('node_modules with exception', {
	gitignore: 'node_modules/*\n!node_modules/custom-pkg/',
	files: ['node_modules/custom-pkg/index.js', 'node_modules/custom-pkg/src/lib.js', 'node_modules/react/index.js', 'node_modules/lodash/index.js', 'index.js'],
});

runGitignoreTest('build directory with exceptions', {
	gitignore: 'dist/*\n!dist/types/\n!dist/.gitkeep',
	files: ['dist/.gitkeep', 'dist/types/index.d.ts', 'dist/types/lib.d.ts', 'dist/bundles/main.js', 'dist/bundles/vendor.js', 'src/app.js'],
});

runGitignoreTest('coverage directory', {
	gitignore: 'coverage/',
	files: ['coverage/index.html', 'coverage/lcov.info', 'coverage/src/app.js.html', 'src/app.js', 'tests/app.test.js'],
});

runGitignoreTest('IDE directories', {
	gitignore: '.idea/\n.vscode/\n*.swp',
	files: ['.idea/workspace.xml', '.vscode/settings.json', 'index.js', 'temp.swp'],
});

runGitignoreTest('logs and temp files', {
	gitignore: '*.log\n*.tmp\nlogs/\ntemp/',
	files: ['app.log', 'test.tmp', 'logs/debug.log', 'temp/data.json', 'src/app.js'],
});

// Edge cases
runGitignoreTest('only comments', {
	gitignore: '# This is a comment\n# Another comment',
	files: ['app.js', 'test.js'],
});

runGitignoreTest('comments and empty lines', {
	gitignore: '# Comment\n*.log\n\n# Another comment\n*.tmp\n\n',
	files: ['app.log', 'test.tmp', 'index.js'],
});

runGitignoreTest('very deeply nested files', {
	gitignore: '*.log',
	files: ['a/b/c/d/e/f/g/h/test.log', 'a/b/c/d/e/f/g/h/app.js'],
});

runGitignoreTest('dotfiles', {
	gitignore: '.*\n!.gitignore',
	files: ['.env', '.config', '.eslintrc', 'app.js'],
});

runGitignoreTest('negation of dotfiles', {
	gitignore: '.*\n!.env.example',
	files: ['.env', '.env.example', '.config', 'app.js'],
});

runGitignoreTest('multiple wildcards', {
	gitignore: '*-test-*.js',
	files: ['app-test-unit.js', 'lib-test-integration.js', 'app.js', 'test.js'],
});

runGitignoreTest('complex nested structure', {
	gitignore: '*.log\n*.tmp\nnode_modules/*\n!node_modules/keep/\nbuild/\n!build/public/\nbuild/public/*.cache',
	files: ['app.log', 'test.tmp', 'node_modules/keep/index.js', 'node_modules/react/index.js', 'build/public/index.html', 'build/public/app.cache', 'build/private/data.json', 'src/app.js'],
});

runGitignoreTest('pattern with multiple slashes', {
	gitignore: 'src/lib/temp',
	files: ['src/lib/temp', 'src/lib/index.js', 'lib/temp', 'temp'],
});

runGitignoreTest('pattern with trailing slash and negation', {
	gitignore: 'temp/\n!temp/keep/',
	files: ['temp/delete.js', 'temp/keep/important.js', 'app.js'],
	directories: ['temp', 'temp/keep'],
});

// Performance-critical scenarios
runGitignoreTest('large node_modules structure', {
	gitignore: 'node_modules/',
	files: [
		'index.js',
		...Array.from({length: 20}, (_, i) => `node_modules/pkg${i}/index.js`),
		...Array.from({length: 20}, (_, i) => `node_modules/pkg${i}/lib/utils.js`),
	],
});

runGitignoreTest('many ignored extensions', {
	gitignore: '*.log\n*.tmp\n*.cache\n*.swp\n*.bak\n*.old',
	files: ['app.log', 'test.tmp', 'data.cache', 'file.swp', 'backup.bak', 'version.old', 'index.js'],
});

// Patterns with special characters
runGitignoreTest('pattern with brackets', {
	gitignore: '*[generated]*',
	files: ['app[generated].js', 'test-generated-file.js', 'normal.js'],
});

// Subdirectory patterns
runGitignoreTest('subdirectory wildcard pattern', {
	gitignore: 'src/**/*.test.js',
	files: ['src/app.test.js', 'src/lib/utils.test.js', 'tests/app.test.js', 'src/app.js'],
});

runGitignoreTest('multiple directory levels', {
	gitignore: 'a/b/c/',
	files: ['a/b/c/d.js', 'a/b/c/e.js', 'a/b/index.js', 'a/index.js'],
	directories: ['a/b/c'],
});

// Mixed scenarios
runGitignoreTest('combination of anchored and recursive patterns', {
	gitignore: '/temp\n*.log',
	files: ['temp/file.js', 'src/temp', 'app.log', 'src/debug.log', 'index.js'],
	directories: ['temp'],
});

runGitignoreTest('negation with different pattern types', {
	gitignore: '*.js\n!src/**/*.js\n!*.config.js',
	files: ['app.js', 'webpack.config.js', 'src/index.js', 'src/lib/utils.js', 'tests/app.js'],
});

runGitignoreTest('overlapping patterns', {
	gitignore: '*.log\ntest.*\n!test.js',
	files: ['app.log', 'test.log', 'test.js', 'test.tmp', 'index.js'],
});

// A symbolic link is not a directory to Git, whatever it points at, so a rule that ends in a separator says nothing about the link itself. The filter asked `stat`, which follows the link, and dropped it where Git keeps it.
//
// What the link points at is another question: the matcher reads a rule that names a directory as excluding what the directory holds, with no way to tell that this entry is a link, so the files below it stay excluded. Git does not walk into a link either, so its list of files has none of them.
test('a rule that names a directory does not match a symbolic link to one', async () => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'real'));
	fs.writeFileSync(path.join(cwd, 'real', 'x.js'), '');
	fs.symlinkSync(path.join(cwd, 'real'), path.join(cwd, 'linkdir'), 'dir');
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'linkdir/\n');

	const results = async options => {
		const result = await runGlobby('**', {cwd, gitignore: true, ...options});
		return result.sort();
	};

	assert.deepStrictEqual(await results({}), ['real/x.js']);
	assert.deepStrictEqual(await results({onlyFiles: false}), ['linkdir', 'real', 'real/x.js']);

	// A search that does not follow links reports the link as well, and nothing below it.
	assert.deepStrictEqual(await results({onlyFiles: false, followSymbolicLinks: false}), ['linkdir', 'real', 'real/x.js']);
});

// A rule that names no separator matches the link itself, as it matches any entry, so the link goes and the rule's exclusion of what a directory holds does too.
test('a plain rule still names a symbolic link to a directory', async () => {
	const cwd = temporaryDirectory();
	fs.mkdirSync(path.join(cwd, 'real'));
	fs.writeFileSync(path.join(cwd, 'real', 'x.js'), '');
	fs.symlinkSync(path.join(cwd, 'real'), path.join(cwd, 'linkdir'), 'dir');
	fs.writeFileSync(path.join(cwd, '.gitignore'), 'linkdir\n');

	const results = async options => {
		const result = await runGlobby('**', {cwd, gitignore: true, ...options});
		return result.sort();
	};

	assert.deepStrictEqual(await results({}), ['real/x.js']);
	assert.deepStrictEqual(await results({onlyFiles: false}), ['real', 'real/x.js']);
});
