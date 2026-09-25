import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {temporaryDirectory} from 'tempy';
import {globby, globbySync, globbyStream} from '../index.js';
import {getGlobalGitignoreFile, getGlobalGitignoreFileAsync} from '../ignore.js';

export const PROJECT_ROOT = fileURLToPath(new URL('..', import.meta.url));

export const getPathValues = filePath => [filePath, pathToFileURL(filePath)];

export const createContextAwareFs = () => {
	const customFs = {
		...fs,
	};

	const customPromises = {
		...fs.promises,
		readFile(...args) {
			if (this !== customPromises) {
				throw new Error('Detached promises.readFile context');
			}

			return fs.promises.readFile(...args);
		},
		stat(...args) {
			if (this !== customPromises) {
				throw new Error('Detached promises.stat context');
			}

			return fs.promises.stat(...args);
		},
	};

	customFs.promises = customPromises;

	customFs.stat = async function (...args) {
		if (this !== customFs) {
			throw new Error('Detached stat context');
		}

		return fs.promises.stat(...args);
	};

	customFs.statSync = function (...args) {
		if (this !== customFs) {
			throw new Error('Detached statSync context');
		}

		return fs.statSync(...args);
	};

	customFs.readFileSync = function (...args) {
		if (this !== customFs) {
			throw new Error('Detached readFileSync context');
		}

		return fs.readFileSync(...args);
	};

	return customFs;
};

export const createCountingFs = () => {
	const counts = new Map();
	const increment = filePath => {
		const normalizedPath = path.resolve(filePath);
		counts.set(normalizedPath, (counts.get(normalizedPath) ?? 0) + 1);
	};

	const customFs = {
		...fs,
	};

	const customPromises = {
		...fs.promises,
		async readFile(filePath, ...args) {
			if (this !== customPromises) {
				throw new Error('Detached promises.readFile context');
			}

			increment(filePath);
			return fs.promises.readFile(filePath, ...args);
		},
		async stat(...args) {
			if (this !== customPromises) {
				throw new Error('Detached promises.stat context');
			}

			return fs.promises.stat(...args);
		},
	};

	customFs.promises = customPromises;

	customFs.readFileSync = function (filePath, ...args) {
		if (this !== customFs) {
			throw new Error('Detached readFileSync context');
		}

		increment(filePath);
		return fs.readFileSync(filePath, ...args);
	};

	customFs.statSync = function (...args) {
		if (this !== customFs) {
			throw new Error('Detached statSync context');
		}

		return fs.statSync(...args);
	};

	return {
		fs: customFs,
		getReadCount: filePath => counts.get(path.resolve(filePath)) ?? 0,
	};
};

export const createTemporaryGitRepository = () => {
	const repository = temporaryDirectory();
	fs.mkdirSync(path.join(repository, '.git'));
	return repository;
};

export const invalidPatterns = [
	'',
	[''],
	{},
	[{}],
	true,
	[true],
	false,
	[false],
	null,
	[null],
	undefined,
	[undefined],
	NaN,
	[NaN],
	5,
	[5],
	function () {},
	[function () {}],
	[['string']],
];

export const isUnique = array => new Set(array).size === array.length;

export const setGitConfigGlobal = (t, configFile) => setEnvironmentVariables(t, {GIT_CONFIG_GLOBAL: configFile});

export const writeFile = (filePath, content = '') => {
	fs.mkdirSync(path.dirname(filePath), {recursive: true});
	fs.writeFileSync(filePath, content, 'utf8');
};

export const writeGitConfig = (directory, content, fileName = '.gitconfig') => {
	const configFile = path.join(directory, fileName);
	writeFile(configFile, content);
	return configFile;
};

export const writeGlobalGitignore = (directory, fileName, content) => {
	const globalIgnorePath = path.join(directory, fileName);
	writeFile(globalIgnorePath, content);
	return globalIgnorePath;
};

// Checks that `getGlobalGitignoreFile` and `getGlobalGitignoreFileAsync` both give `expected`, or both fail with a message matching it when it is a RegExp.
export const assertGlobalGitignoreFile = async (options, expected) => {
	if (expected instanceof RegExp) {
		assert.throws(() => getGlobalGitignoreFile(options), {message: expected});
		await assert.rejects(getGlobalGitignoreFileAsync(options), {message: expected});
		return;
	}

	assert.deepStrictEqual(getGlobalGitignoreFile(options), expected);
	assert.deepStrictEqual(await getGlobalGitignoreFileAsync(options), expected);
};

export const createGlobalGitignoreConfig = content => {
	const directory = temporaryDirectory();
	const globalIgnorePath = path.join(directory, '.gitignore_global');
	const configFile = path.join(directory, '.gitconfig');
	fs.writeFileSync(globalIgnorePath, content, 'utf8');
	fs.writeFileSync(configFile, `[core]\n\texcludesfile = ${globalIgnorePath}\n`, 'utf8');
	return {globalIgnorePath, configFile};
};

const stabilizeResult = result => result
	.map(fastGlobResult => {
		// In `objectMode`, `fastGlobResult.dirent` contains a function that makes the deep comparison fail. `fastGlobResult.stats` contains different `atime`.
		if (typeof fastGlobResult === 'object') {
			const {dirent, stats, ...rest} = fastGlobResult;
			// `name` is fast-glob's, and it is the whole path rather than the base name for an entry a literal pattern matched, so which of two searches found a file first decides what it holds. The base name is what it names either way.
			return {...rest, name: path.posix.basename(rest.name)};
		}

		return fastGlobResult;
	})
	.sort((a, b) => (a.path ?? a).localeCompare(b.path ?? b));

export const runGlobby = async (patterns, options) => {
	const syncResult = globbySync(patterns, options);
	const promiseResult = await globby(patterns, options);
	const streamResult = await globbyStream(patterns, options).toArray();

	const result = stabilizeResult(promiseResult);
	assert.deepStrictEqual(
		stabilizeResult(syncResult),
		result,
		'globbySync() result is different than globby()',
	);
	assert.deepStrictEqual(
		stabilizeResult(streamResult),
		result,
		'globbyStream() result is different than globby()',
	);

	return promiseResult;
};

// After hooks run in registration order, so repeated changes in one test share the originals from before its first change.
const originalEnvironmentValues = new WeakMap();

export const setEnvironmentVariables = (t, variables) => {
	let originals = originalEnvironmentValues.get(t);
	if (!originals) {
		originals = new Map();
		originalEnvironmentValues.set(t, originals);
		t.after(() => {
			for (const [key, value] of originals) {
				if (value === undefined) {
					delete process.env[key];
				} else {
					process.env[key] = value;
				}
			}
		});
	}

	for (const [key, value] of Object.entries(variables)) {
		if (!originals.has(key)) {
			originals.set(key, process.env[key]);
		}

		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}
};

export const setHomeDirectoryEnvironmentVariables = (t, homeDirectory) => {
	const {root} = path.parse(homeDirectory);
	const homePath = root ? homeDirectory.slice(root.length - 1) : homeDirectory;

	setEnvironmentVariables(t, {
		HOME: homeDirectory,
		USERPROFILE: homeDirectory,
		HOMEDRIVE: root ? root.slice(0, -1) : undefined,
		HOMEPATH: root ? homePath : undefined,
	});
};

// Points the home directory and XDG_CONFIG_HOME at a new empty directory, so the default global ignore file of the machine running the tests is not read.
export const setEmptyHomeDirectory = t => {
	const homeDirectory = temporaryDirectory();
	setHomeDirectoryEnvironmentVariables(t, homeDirectory);
	setEnvironmentVariables(t, {XDG_CONFIG_HOME: path.join(homeDirectory, '.config')});
	return homeDirectory;
};
