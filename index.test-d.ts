import fs from 'node:fs';
import {type Buffer} from 'node:buffer';
import type {Readable} from 'node:stream';
import {expectAssignable, expectError, expectType} from 'tsd';
import type FastGlob from 'fast-glob';
import * as globbyModule from './index.js';
import {
	type GlobTask,
	type GlobEntry,
	type GlobbyStream,
	type GlobbyEntryStream,
	type GlobbyFilterFunction,
	type GlobbyOptions,
	globby,
	globbySync,
	globbyStream,
	generateGlobTasks,
	generateGlobTasksSync,
	isDynamicPattern,
	isGitIgnored,
	isGitIgnoredSync,
	isIgnoredByIgnoreFiles,
	isIgnoredByIgnoreFilesSync,
} from './index.js';

const __dirname = '';

// Globby
expectType<Promise<string[]>>(globby('*.tmp'));
expectType<Promise<string[]>>(globby(['a.tmp', '*.tmp', '!{c,d,e}.tmp']));

expectType<Promise<string[]>>(globby('*.tmp', {expandDirectories: false}));
expectType<Promise<string[]>>(globby('*.tmp', {expandDirectories: ['a*', 'b*']}));
expectType<Promise<string[]>>(globby('*.tmp', {
	expandDirectories: {
		files: ['a', 'b'],
		extensions: ['tmp'],
	},
}));
expectType<Promise<string[]>>(globby('*.tmp', {gitignore: true}));
expectType<Promise<string[]>>(globby('*.tmp', {globalGitignore: true}));
expectType<Promise<string[]>>(globby('*.tmp', {ignore: ['**/b.tmp']}));

for (const ignore of ['**/b.tmp', ['**/b.tmp'] as const]) {
	expectType<Promise<string[]>>(globby('*.tmp', {ignore}));
	expectType<string[]>(globbySync('*.tmp', {ignore}));
	expectType<GlobbyStream>(globbyStream('*.tmp', {ignore}));
	expectType<Promise<GlobTask[]>>(generateGlobTasks('*.tmp', {ignore}));
	expectType<GlobTask[]>(generateGlobTasksSync('*.tmp', {ignore}));
	expectType<boolean>(isDynamicPattern('*.tmp', {ignore}));
}

expectError(globby('*.tmp', {ignore: 1}));
expectError(globby('*.tmp', {ignore: [1] as const}));

const generatedTaskOptions = generateGlobTasksSync('*.tmp', {cwd: new URL('file:///tmp')})[0].options;
expectType<string | undefined>(generatedTaskOptions.cwd);
expectAssignable<FastGlob.Options>(generatedTaskOptions);
expectType<string[] | undefined>(generatedTaskOptions.ignore);
generatedTaskOptions.ignore = ['different.tmp'];
generatedTaskOptions.ignore?.push('last.tmp');

expectType<Promise<GlobEntry[]>>(globby('*.tmp', {objectMode: true}));
expectType<Promise<GlobEntry[]>>(globby('*.tmp', {stats: true}));

expectError(globbyModule.globPaths);

// Globby (sync)
expectType<string[]>(globbySync('*.tmp'));
expectType<string[]>(globbySync(['a.tmp', '*.tmp', '!{c,d,e}.tmp']));

expectType<string[]>(globbySync('*.tmp', {expandDirectories: false}));
expectType<string[]>(globbySync('*.tmp', {expandDirectories: ['a*', 'b*']}));
expectType<string[]>(globbySync('*.tmp', {
	expandDirectories: {
		files: ['a', 'b'],
		extensions: ['tmp'],
	},
}));
expectType<string[]>(globbySync('*.tmp', {gitignore: true}));
expectType<string[]>(globbySync('*.tmp', {globalGitignore: true}));
expectType<string[]>(globbySync('*.tmp', {ignore: ['**/b.tmp']}));
expectType<GlobEntry[]>(globbySync('*.tmp', {objectMode: true}));
expectType<GlobEntry[]>(globbySync('*.tmp', {stats: true}));

// Globby (stream)
expectType<GlobbyStream>(globbyStream('*.tmp'));
expectType<GlobbyStream>(globbyStream(['a.tmp', '*.tmp', '!{c,d,e}.tmp']));

expectType<GlobbyStream>(globbyStream('*.tmp', {expandDirectories: false}));
expectType<GlobbyStream>(globbyStream('*.tmp', {expandDirectories: ['a*', 'b*']}));
expectType<GlobbyStream>(globbyStream('*.tmp', {
	expandDirectories: {
		files: ['a', 'b'],
		extensions: ['tmp'],
	},
}));
expectType<GlobbyStream>(globbyStream('*.tmp', {gitignore: true}));
expectType<GlobbyStream>(globbyStream('*.tmp', {globalGitignore: true}));
expectType<GlobbyStream>(globbyStream('*.tmp', {ignore: ['**/b.tmp']}));
expectType<GlobbyEntryStream>(globbyStream('*.tmp', {objectMode: true}));
expectType<GlobbyEntryStream>(globbyStream('*.tmp', {stats: true}));
expectType<GlobbyEntryStream>(globbyStream('*.tmp', {objectMode: true, gitignore: true}));
expectType<GlobbyEntryStream>(globbyStream('*.tmp', {stats: true, gitignore: true}));

for (const stream of [globbyStream('*.tmp'), globbyStream('*.tmp', {objectMode: true}), globbyStream('*.tmp', {stats: true})]) {
	expectAssignable<Readable>(stream);
	expectType<boolean>(stream.destroyed);
	stream.destroy();
}

// eslint-disable-next-line unicorn/prefer-top-level-await
(async () => {
	const streamResult = await Array.fromAsync(globbyStream('*.tmp'));

	// With the GlobbyStream interface, we can properly type the result as string[]
	expectType<string[]>(streamResult);
})();

// eslint-disable-next-line unicorn/prefer-top-level-await
(async () => {
	const streamResult = await Array.fromAsync(globbyStream('*.tmp', {objectMode: true}));

	expectType<GlobEntry[]>(streamResult);
})();

// eslint-disable-next-line unicorn/prefer-top-level-await
(async () => {
	const streamResult = await Array.fromAsync(globbyStream('*.tmp', {stats: true}));

	expectType<GlobEntry[]>(streamResult);
})();

// GenerateGlobTasks
expectType<Promise<GlobTask[]>>(generateGlobTasks('*.tmp'));
expectType<Promise<GlobTask[]>>(generateGlobTasks(['a.tmp', '*.tmp', '!{c,d,e}.tmp']));

expectType<Promise<GlobTask[]>>(generateGlobTasks('*.tmp', {expandDirectories: false}));
expectType<Promise<GlobTask[]>>(generateGlobTasks('*.tmp', {expandDirectories: ['a*', 'b*']}));
expectType<Promise<GlobTask[]>>(generateGlobTasks('*.tmp', {
	expandDirectories: {
		files: ['a', 'b'],
		extensions: ['tmp'],
	},
}));
expectType<Promise<GlobTask[]>>(generateGlobTasks('*.tmp', {gitignore: true}));
expectType<Promise<GlobTask[]>>(generateGlobTasks('*.tmp', {ignore: ['**/b.tmp']}));
expectError(generateGlobTasks('*.tmp', {globalGitignore: true}));

// GenerateGlobTasksSync
expectType<GlobTask[]>(generateGlobTasksSync('*.tmp'));
expectType<GlobTask[]>(generateGlobTasksSync(['a.tmp', '*.tmp', '!{c,d,e}.tmp']));

expectType<GlobTask[]>(generateGlobTasksSync('*.tmp', {expandDirectories: false}));
expectType<GlobTask[]>(generateGlobTasksSync('*.tmp', {expandDirectories: ['a*', 'b*']}));
expectType<GlobTask[]>(generateGlobTasksSync('*.tmp', {
	expandDirectories: {
		files: ['a', 'b'],
		extensions: ['tmp'],
	},
}));
expectType<GlobTask[]>(generateGlobTasksSync('*.tmp', {gitignore: true}));
expectType<GlobTask[]>(generateGlobTasksSync('*.tmp', {ignore: ['**/b.tmp']}));
expectError(generateGlobTasksSync('*.tmp', {globalGitignore: true}));

// IsDynamicPattern
expectType<boolean>(isDynamicPattern('**'));
expectType<boolean>(isDynamicPattern(['**', 'path1', 'path2']));
expectType<boolean>(isDynamicPattern(['**', 'path1', 'path2'], {extglob: false}));
expectType<boolean>(isDynamicPattern(['**'], {cwd: new URL('file:///path/to/cwd')}));
expectType<boolean>(isDynamicPattern(['**'], {cwd: __dirname}));
expectType<boolean>(isDynamicPattern('**', {fs: {statSync: fs.statSync}}));
expectType<boolean>(isDynamicPattern('**', {cwd: new URL('file:///path/to/cwd'), fs: {promises: {stat: fs.promises.stat}}}));
expectError(isDynamicPattern('**', {fs: {statSync: true}}));

// IsGitIgnored
expectType<Promise<GlobbyFilterFunction>>(isGitIgnored());
expectType<Promise<GlobbyFilterFunction>>(isGitIgnored({
	cwd: __dirname,
}));
expectType<Promise<GlobbyFilterFunction>>(isGitIgnored({
	cwd: new URL('file:///path/to/cwd'),
}));

// Supported option: suppressErrors
expectType<Promise<GlobbyFilterFunction>>(isGitIgnored({
	suppressErrors: true,
}));

// Supported option: deep
expectType<Promise<GlobbyFilterFunction>>(isGitIgnored({
	deep: 2,
}));

// Supported option: ignore
expectType<Promise<GlobbyFilterFunction>>(isGitIgnored({
	ignore: ['**/node_modules'],
}));

// Supported option: followSymbolicLinks
expectType<Promise<GlobbyFilterFunction>>(isGitIgnored({
	followSymbolicLinks: false,
}));

// Supported option: concurrency
expectType<Promise<GlobbyFilterFunction>>(isGitIgnored({
	concurrency: 4,
}));

// Supported option: throwErrorOnBrokenSymbolicLink
expectType<Promise<GlobbyFilterFunction>>(isGitIgnored({
	throwErrorOnBrokenSymbolicLink: false,
}));

// Multiple supported options combined
expectType<Promise<GlobbyFilterFunction>>(isGitIgnored({
	cwd: __dirname,
	suppressErrors: true,
	deep: 1,
	ignore: ['**/node_modules', '**/dist'],
	followSymbolicLinks: false,
	concurrency: 8,
	throwErrorOnBrokenSymbolicLink: false,
}));

// IsGitIgnoredSync
expectType<GlobbyFilterFunction>(isGitIgnoredSync());
expectType<GlobbyFilterFunction>(isGitIgnoredSync({
	cwd: __dirname,
}));
expectType<GlobbyFilterFunction>(isGitIgnoredSync({
	cwd: new URL('file:///path/to/cwd'),
}));

// Supported option: suppressErrors (sync)
expectType<GlobbyFilterFunction>(isGitIgnoredSync({
	suppressErrors: true,
}));

// Supported option: deep (sync)
expectType<GlobbyFilterFunction>(isGitIgnoredSync({
	deep: 2,
}));

// Supported option: ignore (sync)
expectType<GlobbyFilterFunction>(isGitIgnoredSync({
	ignore: ['**/node_modules'],
}));

// Supported option: followSymbolicLinks (sync)
expectType<GlobbyFilterFunction>(isGitIgnoredSync({
	followSymbolicLinks: false,
}));

// Supported option: concurrency (sync)
expectType<GlobbyFilterFunction>(isGitIgnoredSync({
	concurrency: 4,
}));

// Supported option: throwErrorOnBrokenSymbolicLink (sync)
expectType<GlobbyFilterFunction>(isGitIgnoredSync({
	throwErrorOnBrokenSymbolicLink: true,
}));

// Multiple supported options combined (sync)
expectType<GlobbyFilterFunction>(isGitIgnoredSync({
	cwd: __dirname,
	suppressErrors: true,
	deep: 1,
	ignore: ['**/node_modules', '**/dist'],
	followSymbolicLinks: false,
	concurrency: 4,
	throwErrorOnBrokenSymbolicLink: false,
}));

expectError(isIgnoredByIgnoreFiles('**/.gitignore', {globalGitignore: true}));
expectError(isIgnoredByIgnoreFilesSync('**/.gitignore', {globalGitignore: true}));

// An `objectMode` or `stats` that is a boolean rather than a literal cannot promise which shape comes
// back, and the plain overload would promise strings where the entries are objects.
declare const isObjectMode: boolean;
declare const hasStats: boolean;
expectType<Promise<Array<string | GlobEntry>>>(globby('*.tmp', {stats: hasStats}));
expectType<Array<string | GlobEntry>>(globbySync('*.tmp', {stats: hasStats}));
expectType<Promise<Array<string | GlobEntry>>>(globby('*.tmp', {objectMode: false, stats: hasStats}));
expectType<Array<string | GlobEntry>>(globbySync('*.tmp', {objectMode: false, stats: hasStats}));
// eslint-disable-next-line unicorn/prefer-top-level-await
(async () => {
	const streamResult = await Array.fromAsync(globbyStream('*.tmp', {stats: hasStats}));

	expectType<Array<string | GlobEntry>>(streamResult);
})();

expectType<Promise<Array<string | GlobEntry>>>(globby('*.tmp', {objectMode: isObjectMode}));
expectType<Array<string | GlobEntry>>(globbySync('*.tmp', {objectMode: isObjectMode}));
// eslint-disable-next-line unicorn/prefer-top-level-await
(async () => {
	const streamResult = await Array.fromAsync(globbyStream('*.tmp', {objectMode: isObjectMode}));

	expectType<Array<string | GlobEntry>>(streamResult);
})();

// A literal `false` promises strings, like leaving the option out.
expectType<Promise<string[]>>(globby('*.tmp', {objectMode: false}));
expectType<string[]>(globbySync('*.tmp', {objectMode: false, stats: false}));
expectType<GlobbyStream>(globbyStream('*.tmp', {objectMode: false}));

// Either option being true promises entries, even when the other is false.
expectType<Promise<GlobEntry[]>>(globby('*.tmp', {objectMode: false, stats: true}));
expectType<GlobEntry[]>(globbySync('*.tmp', {objectMode: false, stats: true}));
expectType<GlobbyEntryStream>(globbyStream('*.tmp', {objectMode: false, stats: true}));
expectType<Promise<GlobEntry[]>>(globby('*.tmp', {objectMode: true, stats: false}));
expectType<GlobEntry[]>(globbySync('*.tmp', {objectMode: true, stats: false}));
expectType<GlobbyEntryStream>(globbyStream('*.tmp', {objectMode: true, stats: false}));

declare const someOptions: GlobbyOptions;
expectType<string[]>(globbySync('*.tmp', someOptions));

// A custom fs can offer the methods globby reads the ignore files with.
expectType<string[]>(globbySync('*.tmp', {gitignore: true, fs: {readFileSync: fs.readFileSync, promises: {readFile: fs.promises.readFile}}}));
expectType<Promise<GlobbyFilterFunction>>(isGitIgnored({fs: {readFile: fs.readFile, realpathSync: fs.realpathSync}}));
expectType<Promise<string[]>>(globby('*.tmp', {gitignore: true, fs: {readFile: fs.promises.readFile}}));
expectType<GlobbyStream>(globbyStream('*.tmp', {gitignore: true, fs: {readFile: fs.promises.readFile}}));
expectType<Promise<GlobbyFilterFunction>>(isGitIgnored({fs: {readFile: fs.promises.readFile}}));

const callbackFileSystem = {
	// eslint-disable-next-line @typescript-eslint/no-restricted-types -- Node.js callbacks use null for success.
	readFile(filePath: string, encoding: 'utf8', callback: (error: NodeJS.ErrnoException | null, content: string) => void) {
		// eslint-disable-next-line n/prefer-promises/fs -- Exercise the callback reader contract.
		fs.readFile(filePath, encoding, callback);
	},
};
const promiseFileSystem = {
	async readFile(filePath: string, encoding: 'utf8') {
		return fs.promises.readFile(filePath, encoding);
	},
};
const asyncCallbackFileSystem = {
	// eslint-disable-next-line @typescript-eslint/no-restricted-types -- Node.js callbacks use null for success.
	async readFile(filePath: string, encoding: 'utf8', callback: (error: NodeJS.ErrnoException | null, content: string) => void) {
		callback(null, await fs.promises.readFile(filePath, encoding));
	},
};

expectType<Promise<GlobbyFilterFunction>>(isGitIgnored({fs: {promises: promiseFileSystem}}));

for (const customFs of [callbackFileSystem, promiseFileSystem, asyncCallbackFileSystem, {promises: promiseFileSystem}]) {
	expectType<Promise<string[]>>(globby('*.tmp', {gitignore: true, fs: customFs}));
	expectType<GlobbyStream>(globbyStream('*.tmp', {gitignore: true, fs: customFs}));
	expectType<Promise<GlobbyFilterFunction>>(isGitIgnored({fs: customFs}));
}

const synchronousFileSystem = {
	readFileSync(filePath: string, encoding: 'utf8') {
		return fs.readFileSync(filePath, encoding);
	},
};
expectType<string[]>(globbySync('*.tmp', {gitignore: true, fs: synchronousFileSystem}));
expectType<GlobbyFilterFunction>(isGitIgnoredSync({fs: synchronousFileSystem}));

expectError(globby('*.tmp', {fs: {readFile: async () => 1}}));
expectError(isGitIgnored({fs: {promises: {readFile: async () => 1}}}));
expectError(globbySync('*.tmp', {fs: {readFileSync: () => 1}}));
expectType<Promise<string[]>>(globby('*.tmp', {fs: {promises: {lstat: fs.promises.lstat}}}));

const pathFileSystem = {
	statSync: fs.statSync,
	realpathSync(filePath: string) {
		return fs.realpathSync(filePath);
	},
	promises: {
		async stat(filePath: string) {
			return fs.promises.stat(filePath);
		},
		async lstat(filePath: string) {
			return fs.promises.lstat(filePath);
		},
	},
};
expectType<Promise<string[]>>(globby('*.tmp', {gitignore: true, fs: pathFileSystem}));
expectType<string[]>(globbySync('*.tmp', {gitignore: true, fs: pathFileSystem}));
expectType<GlobbyStream>(globbyStream('*.tmp', {gitignore: true, fs: pathFileSystem}));
expectType<Promise<GlobbyFilterFunction>>(isGitIgnored({fs: pathFileSystem}));
expectType<GlobbyFilterFunction>(isGitIgnoredSync({fs: pathFileSystem}));
expectType<Promise<string[]>>(globby('*.tmp', {fs: {realpathSync: pathFileSystem.realpathSync}}));
expectType<Promise<string[]>>(globby('*.tmp', {fs: {promises: {stat: pathFileSystem.promises.stat}}}));
expectType<Promise<string[]>>(globby('*.tmp', {fs: {promises: {lstat: pathFileSystem.promises.lstat}}}));

expectError(globby('*.tmp', {fs: {realpathSync: () => 1}}));
expectError(globby('*.tmp', {fs: {promises: {stat: async () => 1}}}));
expectError(globby('*.tmp', {fs: {promises: {lstat: async () => 1}}}));
