import type {Stats} from 'node:fs';
import type {Readable} from 'node:stream';
import type FastGlob from 'fast-glob';

export type GlobEntry = FastGlob.Entry;

export type GlobTask = {
	readonly patterns: string[];
	readonly options: Omit<Options, 'cwd' | 'ignore'> & Pick<FastGlob.Options, 'cwd' | 'ignore'>;
};

export type ExpandDirectoriesOption =
	| boolean
	| readonly string[]
	| {files?: readonly string[]; extensions?: readonly string[]};

type FastGlobOptionsWithoutCwd = Omit<FastGlob.Options, 'cwd' | 'fs' | 'ignore'> & {
	/**
	Glob patterns to exclude from the results. Accepts a string or an array, including a `readonly` array. The array is not modified.

	Negated patterns such as `!keep.js` have no effect. Use the `patterns` argument for ordered inclusions and exclusions.

	For the predicate functions, this option excludes ignore files from the search instead.

	@default []

	@example
	```
	import {globby} from 'globby';

	await globby('**\/*', {ignore: '**\/*.test.js'});
	```
	*/
	ignore?: string | readonly string[];
};

/**
The methods a custom `fs` can offer. Globby reads the ignore files and resolves paths with the ones `fast-glob` does not use.
*/
export type FileSystemAdapter = Partial<FastGlob.FileSystemAdapter> & {
	readonly readFile?: (filePath: string, encoding: 'utf8', callback: (error: NodeJS.ErrnoException | null, content: string) => void) => void | Promise<string | void>; // eslint-disable-line @typescript-eslint/no-restricted-types -- Node.js callbacks use null for success.
	readonly readFileSync?: (filePath: string, encoding: 'utf8') => string;
	readonly realpath?: (filePath: string, callback: (error: NodeJS.ErrnoException | null, resolvedPath: string) => void) => void | Promise<string | void>; // eslint-disable-line @typescript-eslint/no-restricted-types -- Node.js callbacks use null for success.
	readonly realpathSync?: (filePath: string) => string;
	readonly promises?: {
		readonly readFile?: (filePath: string, encoding: 'utf8') => Promise<string>;
		readonly stat?: (filePath: string) => Promise<Stats>;
		readonly realpath?: (filePath: string) => Promise<string>;

		/**
		Inspect entries without following symbolic links during asynchronous searches and filtering.

		@example
		```
		import fs from 'node:fs';
		import {globby} from 'globby';

		await globby('**\/*', {gitignore: true, fs: {promises: {lstat: fs.promises.lstat}}});
		```
		*/
		readonly lstat?: (filePath: string) => Promise<Stats>;
	};
};

/**
Options for the glob functions, in addition to the `fast-glob` ones.

Results are always unique and come back as a normalized path: globby merges several searches into one list, so `unique: false` has no effect, and two spellings of one path, such as `b/` and `b`, are one result.
*/
export type Options = {
	/**
	If set to `true`, `globby` will automatically glob directories for you. A pattern ending in `**\/name` is also expanded when `name` has no glob syntax and either starts with a dot or has no file extension. If you define an `Array`, it will only glob files that match the patterns inside the `Array`. You can also define an `object` with `files` and `extensions` like below:

	Set this option to `false` to disable automatic expansion of both positive patterns and exclusions. Set `onlyFiles: false` to include matched directories.

	An escaped directory pattern from `convertPathToPattern()` can omit the directory itself from results even with `onlyFiles: false` or `onlyDirectories: true`, due to a `fast-glob` limitation. Directory contents are still searched. To include the directory itself, use a glob from its parent, such as `**\/*`.

	For Windows device paths starting with `//?/`, append an explicit glob such as `/**` after conversion to search their contents. Automatic directory expansion for these paths is best effort.

	For literal paths containing glob characters and parent (`..`) segments, use `convertPathToPattern()` even when `braceExpansion` or `extglob` is disabled.

	@default true

	@example
	```
	import {globby} from 'globby';

	const paths = await globby('images', {
		expandDirectories: {
			files: ['cat', 'unicorn', '*.jpg'],
			extensions: ['png']
		}
	});

	console.log(paths);
	//=> ['images/cat.png', 'images/cow.jpg', 'images/rainbow.jpg', 'images/unicorn.png']
	```
	*/
	readonly expandDirectories?: ExpandDirectoriesOption;

	/**
	Respect ignore patterns in `.gitignore` files that apply to the globbed files.

	When enabled, globby searches for `.gitignore` files from the current working directory downward, and if a Git repository is detected (by finding a `.git` directory, or the `.git` file a worktree or a submodule uses), it also respects `.gitignore` files in parent directories up to the repository root. This matches Git's actual behavior where patterns from parent `.gitignore` files apply to subdirectories. A rule from a parent directory can exclude the working directory itself when it appears in the results.

	Gitignore patterns take priority over user patterns, matching Git's behavior. To include gitignored files, set this to `false`.

	Case matching for `.gitignore` and global Git ignore rules follows `core.ignoreCase` in the repository's main Git config, including regular files loaded by `[include]` and `gitdir` or `gitdir/i` `[includeIf]` sections. On a case-insensitive filesystem with `core.ignoreCase=false`, use the on-disk case in literal paths. Write repository-level `gitdir` conditions using the Git directory discovered from the resolved working tree. A condition written through a symbolic link to the working tree can be missed. Git ignore rules are case-insensitive when the repository config is unavailable. Custom `ignoreFiles` rules are always case-insensitive. Case folding applies to ASCII characters, as in Git.

	The `ignore` option applies to the results only. A pattern that could name an ignore file, such as `'**\/.gitignore'`, is not used when searching for the ignore files, so it hides them from the results without disabling this option.

	Ignore-file discovery may read rules in directories that a result exclusion skips. For simple, fixed-depth relative result patterns, Globby can limit `.gitignore` discovery to the depth of the deepest possible result's parent directory. With `globstar: false`, discovery still uses recursive patterns. When setting a finite `deep`, use the on-disk case for `cwd`.

	Rules are read the way Git reads them, bracket expressions included: a `]` as the first character, as in `[]]`, escapes, ranges, negation, and every named class Git reads, such as `[[:alpha:]]` and `[[:space:]]`. A class Git does not read, such as `[[:ascii:]]`, names nothing, as it does in Git, and so does a rule whose bracket expression is never closed.

	`?` and bracket expressions match one UTF-8 byte, as in Git. For example, `??` matches `é`, which takes two bytes.

	Performance: Globby reads `.gitignore` files before globbing. It gives fast-glob patterns to skip the contents of directories it can prove are ignored, such as large `node_modules` or build outputs. For absolute searches, Globby anchors those patterns to `cwd` when it can quote the path. For case-insensitive globs, Globby checks directories inside `cwd` with the Git ignore matcher before reading them. This holds even when negation patterns (like `!important.log`) or parent `.gitignore` files are present: only the rules that provably cannot be re-included by a negation are used to skip directories, while the final filtering still applies every rule. A pattern that ends in a wildcard cannot tell the search that what it matches is a directory, so it skips the contents rather than the whole tree. To read fewer ignore files, use `ignoreFiles: '.gitignore'` to target only the root ignore file. An ignore file inside a `node_modules` below the cwd is not read, by this option or by `ignoreFiles`, since that directory is almost always ignored itself and walking it would make the search much slower.

	@default false
	*/
	readonly gitignore?: boolean;

	/**
	Glob patterns to look for ignore files, which are then used to ignore globbed files.

	This is a more generic form of the `gitignore` option, allowing you to find ignore files with a [compatible syntax](https://git-scm.com/docs/gitignore). For instance, this works with Babel's `.babelignore`, Prettier's `.prettierignore`, or ESLint's `.eslintignore` files.

	The `ignore` option applies to the results only, as with the `gitignore` option.

	Custom ignore file searches follow `followSymbolicLinks`. Patterns whose last component is `.gitignore` skip symbolic links, as Git does.

	Performance tip: Using a specific path like `'.gitignore'` is much faster than recursive patterns.

	@default undefined
	*/
	readonly ignoreFiles?: string | readonly string[];

	/**
	When only negation patterns are provided (e.g., `['!*.json']`), automatically prepend a catch-all pattern (`**\/*`) to match all files before applying negations.

	Set to `false` to return an empty array when only negation patterns are provided. This can be useful when patterns are user-controlled, to avoid unexpectedly matching all files.

	@default true

	@example
	```
	import {globby} from 'globby';

	// Default behavior: matches all files except .json
	await globby(['!*.json']);
	//=> ['file.txt', 'image.png', ...]

	// Disable expansion: returns empty array
	await globby(['!*.json'], {expandNegationOnlyPatterns: false});
	//=> []
	```
	*/
	readonly expandNegationOnlyPatterns?: boolean;

	/**
	Custom file system implementation (useful for testing or virtual file systems).

	Globby uses the custom file system for the methods it provides. It uses the real file system for the other methods. Async searches accept promise, callback, or synchronous methods for `stat`, `lstat`, and `readFile`. Directory iteration uses callback `readdir` in async searches and `readdirSync` in sync searches. Provide the corresponding `readFile` or `readFileSync` methods for ignore files in a virtual tree. With `globalGitignore`, async searches require `fs.promises.stat`, `fs.stat`, or `fs.statSync`, and `globbySync()` requires `fs.statSync`.

	When an adapter provides `stat` without `lstat`, Globby uses native `lstat` to identify symbolic links and the adapter's `stat` for other entries.

	Async ignore discovery can resolve `cwd` with `fs.promises.realpath`, `fs.realpath`, or `fs.realpathSync`. Resolving aliases for `gitdir:` conditions, bounded discovery, or predicate paths uses `fs.realpathSync`. For bounded discovery, return the canonical directory spelling from that method.

	Ignore-file readers receive a string path and the `'utf8'` encoding and must provide the file contents as a string. For virtual repository config files, provide both read and stat methods for the search mode. When the adapter leaves file reads to Node.js, Globby uses the same native file descriptor to check and read the repository config, its includes, and the worktree's `commondir`.

	A callback has to be called with `null` for no error rather than `undefined`, since the search compares the error against `null`.

	@default undefined
	*/
	readonly fs?: FileSystemAdapter;

	/**
	The current working directory in which to search.

	@default process.cwd()
	*/
	readonly cwd?: URL | string;
} & FastGlobOptionsWithoutCwd;

export type GlobbyOptions = Options & {
	/**
	Respect ignore patterns in the global gitignore file configured via `git config core.excludesfile`.

	Values from `[include]` and `gitdir` or `gitdir/i` `[includeIf]` sections inside those user-level config files are also respected.

	Patterns in the global gitignore are treated as root-level patterns, matching Git's own behavior.

	The global ignore file is read as if it were at the top of the repository, with lower precedence than the repository's own ignore files. A local negation can re-include a file, such as `!keep.log` beside a global `*.log`, or a directory, such as `!build/` beside a global `build/`. Re-including a directory allows its contents to be matched against the remaining rules; a file cannot be re-included while its parent directory remains excluded.

	A relative `core.excludesFile` is read from the top of the working tree, which is the directory the search starts in where there is no repository, which is where Git resolves it.

	Globby looks up `core.excludesFile` only in the user-level Git config (`GIT_CONFIG_GLOBAL`, `$XDG_CONFIG_HOME/git/config`, and `~/.gitconfig`). When `core.excludesfile` is unset, it falls back to Git's default user-level ignore file at `$XDG_CONFIG_HOME/git/ignore` or `~/.config/git/ignore`. Other `includeIf` predicates such as `onbranch:` are intentionally not supported. A `~user/` path, which names the home directory of another user, is not supported either.

	When used with a custom `fs`, `globby()` and `globbyStream()` also require `fs.promises.stat`, `fs.stat`, or `fs.statSync`, and `globbySync()` requires `statSync`.

	@default false
	*/
	readonly globalGitignore?: boolean;
};

export type GitignoreOptions = {
	/**
	The current working directory in which to search.

	@default process.cwd()
	*/
	readonly cwd?: URL | string;

	/**
	Suppress errors when encountering directories or files without read permissions.

	By default, fast-glob only suppresses `ENOENT` errors. Set to `true` to suppress any error.

	@default false
	*/
	readonly suppressErrors?: boolean;

	/**
	Specifies the maximum depth of the ignore file search below the start directory. The ignore files above it are read either way, up to the repository root.

	@default Infinity
	*/
	readonly deep?: number;

	/**
	Glob patterns to exclude from ignore file search.

	`.git` and `node_modules` are always excluded from the search below the cwd, so an ignore file inside them is not read. Git does read one in `node_modules`, but that directory is almost always ignored itself, and walking it would make the search much slower.

	Unlike the `ignore` option of `globby()`, which applies to the results only, this one excludes files from the search itself, so a pattern that names an ignore file stops that file from being read. A pattern relative to the `cwd` names the ignore files at or below it, so one above it is named with `../`, as in `../.gitignore`, or with an absolute path.

	@default []
	*/
	readonly ignore?: string | readonly string[];

	/**
	Indicates whether to traverse descendants of symbolic link directories.

	This applies to custom ignore files. Patterns whose last component is `.gitignore` skip symbolic links, as Git does.

	@default true
	*/
	readonly followSymbolicLinks?: boolean;

	/**
	Specifies the maximum number of concurrent requests from a reader to read directories.

	@default os.cpus().length
	*/
	readonly concurrency?: number;

	/**
	Throw an error when symbolic link is broken if `true` or safely return `lstat` call if `false`.

	This applies when a custom ignore file search follows symbolic links.

	@default false
	*/
	readonly throwErrorOnBrokenSymbolicLink?: boolean;

	/**
	Custom file system implementation (useful for testing or virtual file systems).

	The same method rules apply as for the glob functions. Provide the corresponding `readFile` or `readFileSync` methods for ignore files in a virtual tree. The returned predicate uses `fs.realpathSync` when it needs to resolve a path.

	@default undefined
	*/
	readonly fs?: FileSystemAdapter;
};

export type GlobbyFilterFunction = (path: URL | string) => boolean;

type AsyncIterableReadable<Value> = Omit<Readable, typeof Symbol.asyncIterator> & {
	[Symbol.asyncIterator](): NodeJS.AsyncIterator<Value>;
};

/**
A readable stream that yields string paths from glob patterns.
*/
export type GlobbyStream = AsyncIterableReadable<string>;

/**
A readable stream that yields `GlobEntry` objects from glob patterns when `objectMode` is enabled.
*/
export type GlobbyEntryStream = AsyncIterableReadable<GlobEntry>;

/**
Find files and directories using glob patterns.

Note that glob patterns can only contain forward-slashes, not backward-slashes, so if you want to construct a glob pattern from path components, you need to use `path.posix.join()` instead of `path.join()`.

Windows: Patterns with backslashes will silently fail. Use `path.posix.join()` or `convertPathToPattern()`.

A `fast-glob` limitation can make unprefixed bases named `constructor`, `toString`, or `__proto__` throw. Use an explicit glob with a leading `./`, such as `./constructor/*.js`, or set `cwd` to that directory and use `*.js`.

@param patterns - See the supported [glob patterns](https://github.com/sindresorhus/globby#globbing-patterns). Supports negation patterns to exclude files. When using only negation patterns (like `['!*.json']`), globby implicitly prepends a catch-all pattern to match all files before applying negations.
@param options - See the [`fast-glob` options](https://github.com/mrmlnc/fast-glob#options-3) in addition to the ones in this package.
@returns The matching paths.

@example
```
import {globby} from 'globby';

const paths = await globby(['*', '!cake']);

console.log(paths.sort());
//=> ['rainbow', 'unicorn']
```

@example
```
import {globby} from 'globby';

// Negation-only patterns match all files except the negated ones
const paths = await globby(['!*.json', '!*.xml'], {cwd: 'config'});

console.log(paths);
//=> ['config.js', 'settings.yaml']
```
*/
export function globby(
	patterns: string | readonly string[],
	options: GlobbyOptions & ({objectMode: true} | {stats: true}),
): Promise<GlobEntry[]>;
export function globby(
	patterns: string | readonly string[],
	options?: GlobbyOptions & {objectMode?: false; stats?: false},
): Promise<string[]>;
export function globby(
	patterns: string | readonly string[],
	options: GlobbyOptions & ({objectMode: boolean} | {stats: boolean}),
): Promise<Array<string | GlobEntry>>;
// A literal `false` has to be read before a `boolean`, which it also is, and a `GlobbyOptions` value, whose `objectMode` may be anything, keeps promising strings, so the two string signatures cannot be one.
export function globby(
	patterns: string | readonly string[],
	options?: GlobbyOptions, // eslint-disable-line @typescript-eslint/unified-signatures
): Promise<string[]>;

/**
Find files and directories using glob patterns.

Note that glob patterns can only contain forward-slashes, not backward-slashes, so if you want to construct a glob pattern from path components, you need to use `path.posix.join()` instead of `path.join()`.

@param patterns - See the supported [glob patterns](https://github.com/sindresorhus/globby#globbing-patterns).
@param options - See the [`fast-glob` options](https://github.com/mrmlnc/fast-glob#options-3) in addition to the ones in this package.
@returns The matching paths.
*/
export function globbySync(
	patterns: string | readonly string[],
	options: GlobbyOptions & ({objectMode: true} | {stats: true}),
): GlobEntry[];
export function globbySync(
	patterns: string | readonly string[],
	options?: GlobbyOptions & {objectMode?: false; stats?: false},
): string[];
export function globbySync(
	patterns: string | readonly string[],
	options: GlobbyOptions & ({objectMode: boolean} | {stats: boolean}),
): Array<string | GlobEntry>;
// See `globby`.
export function globbySync(
	patterns: string | readonly string[],
	options?: GlobbyOptions, // eslint-disable-line @typescript-eslint/unified-signatures
): string[];

/**
Find files and directories using glob patterns.

Note that glob patterns can only contain forward-slashes, not backward-slashes, so if you want to construct a glob pattern from path components, you need to use `path.posix.join()` instead of `path.join()`.

@param patterns - See the supported [glob patterns](https://github.com/sindresorhus/globby#globbing-patterns).
@param options - See the [`fast-glob` options](https://github.com/mrmlnc/fast-glob#options-3) in addition to the ones in this package.
@returns The stream of matching paths.

@example
```
import {globbyStream} from 'globby';

for await (const path of globbyStream('*.tmp')) {
	console.log(path);
}
```
*/
export function globbyStream(
	patterns: string | readonly string[],
	options: GlobbyOptions & ({objectMode: true} | {stats: true}),
): GlobbyEntryStream;
export function globbyStream(
	patterns: string | readonly string[],
	options?: GlobbyOptions & {objectMode?: false; stats?: false},
): GlobbyStream;
export function globbyStream(
	patterns: string | readonly string[],
	options: GlobbyOptions & ({objectMode: boolean} | {stats: boolean}),
): AsyncIterableReadable<string | GlobEntry>;
// See `globby`.
export function globbyStream(
	patterns: string | readonly string[],
	options?: GlobbyOptions, // eslint-disable-line @typescript-eslint/unified-signatures
): GlobbyStream;

/**
Note that the tasks are a snapshot of the file system: whether a pattern names a directory is decided while they are built, so running the same tasks again does not take a later change into consideration. Run this method again rather than holding on to the tasks.

The `gitignore`, `globalGitignore` and `ignoreFiles` options are not part of the tasks: they work by filtering the results, which a `fast-glob` search cannot express.

@param patterns - See the supported [glob patterns](https://github.com/sindresorhus/globby#globbing-patterns).
@param options - See the [`fast-glob` options](https://github.com/mrmlnc/fast-glob#options-3) in addition to the ones in this package.
@returns An array of objects in the format `{patterns: string[], options: object}`, which can be passed as arguments to [`fast-glob`](https://github.com/mrmlnc/fast-glob). This is useful for other globbing-related packages.
*/
export function generateGlobTasks(
	patterns: string | readonly string[],
	options?: Options,
): Promise<GlobTask[]>;

/**
Generate glob tasks synchronously.

@see generateGlobTasks

@returns An array of objects in the format `{patterns: string[], options: object}`, which can be passed as arguments to [`fast-glob`](https://github.com/mrmlnc/fast-glob). This is useful for other globbing-related packages.
*/
export function generateGlobTasksSync(
	patterns: string | readonly string[],
	options?: Options,
): GlobTask[];

/**
Note that the options affect the results.

This function is backed by [`fast-glob`](https://github.com/mrmlnc/fast-glob#isdynamicpatternpattern-options).

@param patterns - See the supported [glob patterns](https://github.com/sindresorhus/globby#globbing-patterns).
@param options - See the [`fast-glob` options](https://github.com/mrmlnc/fast-glob#options-3).
@returns Whether there are any special glob characters in the `patterns`.
*/
export function isDynamicPattern(
	patterns: string | readonly string[],
	options?: FastGlobOptionsWithoutCwd & Pick<Options, 'fs'> & {
		/**
		The current working directory in which to search.

		@default process.cwd()
		*/
		readonly cwd?: URL | string;
	},
): boolean;

/**
A rule in an ignore file inside a directory the rules already exclude cannot re-include anything there, the same as git: a file whose parent directory is excluded is not re-included.

The `.gitignore` files above the `cwd` are read too, up to the repository root, the same as the `gitignore` option does for the glob functions. Outside a repository only the files at or below the `cwd` are read.

A rule that ends in a separator names a directory, so a directory has to be asked about with one: `isIgnored('build')` is `false` where `isIgnored('build/')` is `true`. The glob functions work that out for themselves.

@returns A filter function indicating whether a given path is ignored via a `.gitignore` file.

@example
```
import {isGitIgnored} from 'globby';

const isIgnored = await isGitIgnored();

console.log(isIgnored('some/file'));
```
*/
export function isGitIgnored(options?: GitignoreOptions): Promise<GlobbyFilterFunction>;

/**
Create a Git ignore predicate synchronously.

@see isGitIgnored

@returns A filter function indicating whether a given path is ignored via a `.gitignore` file.
*/
export function isGitIgnoredSync(options?: GitignoreOptions): GlobbyFilterFunction;

/**
Converts a path to a pattern by escaping special glob characters like `()`, `[]`, `{}`. On Windows, also converts backslashes to forward slashes.

Use this when your literal paths contain characters with special meaning in globs.

When expanding a directory whose name starts with `!`, omit a leading `./` before conversion.

@param source - A file system path to convert to a safe glob pattern.
@returns The path with special glob characters escaped.

@example
```
import {globby, convertPathToPattern} from 'globby';

// ❌ Fails - parentheses are glob syntax
await globby('C:/Program Files (x86)/*.txt');
//=> []

// ✅ Works
const base = convertPathToPattern('C:/Program Files (x86)');
await globby(`${base}/*.txt`);
//=> ['C:/Program Files (x86)/file.txt']
```
*/
export function convertPathToPattern(source: string): FastGlob.Pattern;

/**
Check if a path is ignored by the ignore files.

Pass the `gitignore` option to also read the `.gitignore` files, at and below the `cwd` and above it up to the repository root, the way the `gitignore` option does for the glob functions.

@param patterns - See the supported [glob patterns](https://github.com/sindresorhus/globby#globbing-patterns).
@param options - See the [`fast-glob` options](https://github.com/mrmlnc/fast-glob#options-3) in addition to the ones in this package.
@returns A filter function indicating whether a given path is ignored via the ignore files.

This is a more generic form of the `isGitIgnored` function, allowing you to find ignore files with a [compatible syntax](https://git-scm.com/docs/gitignore). For instance, this works with Babel's `.babelignore`, Prettier's `.prettierignore`, or ESLint's `.eslintignore` files.

@example
```
import {isIgnoredByIgnoreFiles} from 'globby';

const isIgnored = await isIgnoredByIgnoreFiles('**\/.gitignore');

console.log(isIgnored('some/file'));
```
*/
export function isIgnoredByIgnoreFiles(
	patterns: string | readonly string[],
	options?: Options,
): Promise<GlobbyFilterFunction>;

/**
Check if a path is ignored by the ignore files.

@param patterns - See the supported [glob patterns](https://github.com/sindresorhus/globby#globbing-patterns).
@param options - See the [`fast-glob` options](https://github.com/mrmlnc/fast-glob#options-3) in addition to the ones in this package.
@returns A filter function indicating whether a given path is ignored via the ignore files.

This is a more generic form of the `isGitIgnored` function, allowing you to find ignore files with a [compatible syntax](https://git-scm.com/docs/gitignore). For instance, this works with Babel's `.babelignore`, Prettier's `.prettierignore`, or ESLint's `.eslintignore` files.

@see {@link isIgnoredByIgnoreFiles}

@example
```
import {isIgnoredByIgnoreFilesSync} from 'globby';

const isIgnored = isIgnoredByIgnoreFilesSync('**\/.gitignore');

console.log(isIgnored('some/file'));
```
*/
export function isIgnoredByIgnoreFilesSync(
	patterns: string | readonly string[],
	options?: Options,
): GlobbyFilterFunction;
