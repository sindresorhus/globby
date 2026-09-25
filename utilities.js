import {Buffer} from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {callbackify} from 'node:util';
import fastGlob from 'fast-glob';
import {toPath} from 'unicorn-magic/node';
import gitIgnore, {isPathValid} from 'ignore';
import isPathInside from 'is-path-inside';
import micromatch from 'micromatch';

export const unescapePath = pattern => pattern.replaceAll(/\\(?<character>[^/])/gu, '$<character>');

export const escapeLiteralPatternText = pattern => pattern.replaceAll(/\\[^/]|["'`\u{A0}\u{FEFF}]/gu, text => text.startsWith('\\') ? text : `\\${text}`);

export const expandBraces = pattern => {
	const escaped = escapeLiteralPatternText(pattern);
	const alternatives = micromatch.braces(escaped, {expand: true, nodupes: true, keepEscaping: true}).filter(Boolean);
	return alternatives.length === 1 && unescapePath(alternatives[0]) === unescapePath(pattern) ? [pattern] : alternatives;
};

export const isNegativePattern = pattern => pattern[0] === '!';

// A leading `!` opens an extglob as well as a negation, and `!(…)` is one: it names everything the rest of the pattern matches except what the group names. fast-glob reads the sign the same way, and reading it as a negation moved such a pattern out of the list and into `ignore`, which excluded the wrong files: `['*.js', '!(a).js']` dropped `a.js` and kept everything else.
export const isNegativeGlob = pattern => isNegativePattern(pattern) && pattern[1] !== '(';

// A path is as often written as the string behind a `file:` URL as it is as a `URL`: a `href`, a `link` in a page, a path handed on from a test. `toPath` reads a URL only when it is a `URL`, so a name that needs escaping was read as its escapes, and `a%20b/keep.js` was the name of nothing where the rule that ignores `a b/` had a name to match. A string that is not a file URL reads as the path it is written as, which is what a path spelled like one always was.
//
// A URL of another scheme has no path to read, and `toPath` refuses it with a message about the scheme, naming neither the option nor what to pass instead. It is handed back as it came, so the caller reports it as a value that is not a path, the same as any other.
export const toFileSystemPath = urlOrPath => {
	try {
		return typeof urlOrPath === 'string' && urlOrPath.startsWith('file:')
			? fileURLToPath(urlOrPath)
			: toPath(urlOrPath);
	} catch {
		return urlOrPath;
	}
};

// An empty string is not a name of nothing: joined onto the cwd it names the cwd, which is a directory, so a pattern list holding one expanded to `**` and every file below the cwd came back. An `ignoreFiles` list holding one is rejected the same way. An `ignore` list drops one instead; see `toIgnorePatterns`.
export const assertStringArray = (values, name) => {
	if (values.some(value => typeof value !== 'string' || value === '')) {
		throw new TypeError(`${name} must be a non-empty string or an array of non-empty strings`);
	}
};

/**
The `ignore` option as a list of patterns.

An empty entry names nothing, and a list read from a file line by line ends in one, so it is dropped rather than rejected.

A negated entry names something that is not to be excluded, and the option has no way to re-include anything, since the search excludes before the results reach globby. Handed to fast-glob, the sign is read as the exclusion of what follows, which dropped the file the sign named; it is dropped here instead, so a sign naming nothing to exclude does nothing. An extglob that opens with the sign, `!(a)`, names what it says and stays.

@param {unknown} ignore - The `ignore` option, as given.
@returns {string[]} Entries that can be passed to fast-glob.
*/
export const toIgnorePatterns = ignore => {
	const patterns = ignore ? [ignore].flat() : [];
	if (patterns.some(pattern => typeof pattern !== 'string')) {
		throw new TypeError('The `ignore` option must be a string or an array of strings');
	}

	return patterns.filter(pattern => pattern !== '' && !isNegativeGlob(pattern));
};

/**
The patterns as a list, with the name of the option they came from for the error.

The order the patterns are given in is part of what they mean, since a negation applies to the ones before it, so a pattern repeated in the list is not the same pattern twice: it is a second one, in a second position, and dropping the repeat would move it.

@param {unknown} patterns - The patterns, as given.
@param {string} [name] - The option the patterns came from, as the error names it.
@returns {string[]} Entries that can be passed to fast-glob.
*/
export const toPatternsArray = (patterns, name = 'Patterns') => {
	patterns = [patterns].flat();
	assertStringArray(patterns, name);
	return patterns;
};

/**
Resolve the `cwd` option to a path, or to nothing when there is none.

A `file:` URL becomes a path. A falsy value is no cwd, as an empty path already was, while a value that is neither a path nor a URL is a mistake worth naming: left to whichever path call saw it first, it reported the name of an internal argument instead.

@param {string | URL | undefined} cwd - The `cwd` option, as given.
@returns {string | undefined} The path, or nothing when there is none.
*/
export const normalizeCwdOption = cwd => {
	if (!cwd) {
		return undefined;
	}

	const filePath = toFileSystemPath(cwd);
	if (typeof filePath !== 'string') {
		throw new TypeError('The `cwd` option must be a path or a `file:` URL');
	}

	return filePath;
};

/**
Reject a `cwd` that names something other than a directory, with a message that says so.

A path that cannot be read at all is left to the search, which finds nothing in it.

@param {string} cwd - The `cwd` option, as given.
@param {object} [fsImplementation] - Optional fs implementation.
*/
export const checkCwdOption = (cwd, fsImplementation) => {
	if (!cwd) {
		return;
	}

	// A provided fs implementation comes first, and the real one answers for what it does not offer, the same as everywhere else. Otherwise a `cwd` that is a file reports a raw `ENOTDIR` from the search instead of the message that says what is wrong with it.
	const statSyncMethod = getStatSyncMethod(fsImplementation);

	let stats;
	try {
		stats = statSyncMethod(cwd);
	} catch {
		// If stat fails (e.g., path doesn't exist), let the search handle it
		return;
	}

	checkCwdStats(cwd, stats);
};

const checkCwdStats = (cwd, stats) => {
	if (stats?.isDirectory() === false) {
		throw new Error(`The \`cwd\` option must be a path to a directory, got: ${cwd}`);
	}
};

export const checkCwdOptionAsync = async (cwd, fsImplementation) => {
	if (!cwd) {
		return;
	}

	let stats;
	try {
		stats = await getAsyncStatMethod(fsImplementation)(cwd);
	} catch {
		return;
	}

	checkCwdStats(cwd, stats);
};

/**
Convert a native path to the forward-slash form that the matcher and fast-glob expect.

Only the platform separator becomes a slash. The `slash` package would rewrite every backslash, but on POSIX a backslash is an ordinary character in a file name, so `a\b` must not become `a/b`.

The platform separator is already a forward slash on POSIX, where splitting on it and joining the parts back together with it leaves the path as it is and allocates an array and a string to say so. Every path the predicate is asked about goes through here, so that is a cost worth not paying.

@param {string} value - A path in the platform's own separator.
@returns {string} The same path with forward slashes.
*/
export const toPosixPath = value => path.sep === '/' ? value : value.split(path.sep).join('/');

/**
Normalize a root-anchored pattern to be relative.

On Unix, patterns starting with `/` are interpreted as absolute paths from the filesystem root. This causes inconsistent behavior across platforms since Windows uses different path roots (like `C:\`).

This function strips leading `/` only for root-anchored glob patterns (e.g., `/**`, `/*.txt`, `/foo`), not for real absolute filesystem paths (e.g., `/Users/foo/bar`, `/home/user/project`).

The heuristic: if the pattern has multiple path segments and the first segment contains no glob characters, it's treated as a real absolute path and left unchanged.

@param {string} pattern - The glob as provided by the caller.
*/
export const normalizeAbsolutePatternToRelative = pattern => {
	if (!pattern.startsWith('/')) {
		return pattern;
	}

	const inner = pattern.slice(1);
	const firstSlashIndex = inner.indexOf('/');
	const firstSegment = firstSlashIndex > 0 ? inner.slice(0, firstSlashIndex) : inner;

	// Preserve real absolute paths (multi-segment, non-glob first component like /Users/foo/bar)
	// Strip leading / from root-anchored globs (/**, /*.txt, /foo, /{src,dist}/**)
	return firstSlashIndex > 0 && !fastGlob.isDynamicPattern(firstSegment) ? pattern : inner;
};

// The two name the same place when one sits inside the other, which is what a negation of a directory below the directory a positive pattern is rooted at looks like.
// Each prefix ends in one separator, so a name cannot match the start of a sibling name and the root keeps its single separator.
const absolutePrefixesMatch = (positivePrefix, negativePrefix) => negativePrefix.startsWith(positivePrefix)
	|| positivePrefix.startsWith(negativePrefix);

/**
Get the normalized leading static prefix from an absolute pattern, with a trailing slash to mark its path boundary.

@param {string} pattern - The pattern to inspect.
@returns {string|undefined} Static absolute prefix, for example `/tmp/project/`.
*/
export const getStaticAbsolutePathPrefix = pattern => {
	if (!path.isAbsolute(pattern)) {
		return undefined;
	}

	const staticSegments = [];
	for (const segment of pattern.split('/')) {
		if (!segment) {
			continue;
		}

		if (fastGlob.isDynamicPattern(segment)) {
			break;
		}

		staticSegments.push(segment);
	}

	return staticSegments.length === 0 ? undefined : path.posix.normalize(`/${staticSegments.join('/')}/`);
};

/**
Normalize a negative pattern while preserving true absolute paths when needed.

@param {string} pattern - A negative pattern without the leading `!`.
@param {string[]} [positiveAbsolutePathPrefixes] - Normalized static prefixes with a trailing slash from previous positive absolute patterns.
@param {boolean} [hasRelativePositivePattern] - Whether a relative positive pattern has been seen before this negation.
@returns {string} Normalized pattern.
*/
export const normalizeNegativePattern = (pattern, positiveAbsolutePathPrefixes = [], hasRelativePositivePattern = false) => {
	// Non-absolute patterns pass through unchanged.
	if (!pattern.startsWith('/')) {
		return pattern;
	}

	const normalizedPattern = normalizeAbsolutePatternToRelative(pattern);

	// Dynamic root-anchored patterns (e.g. `/{src,dist}/**`) are always normalized to relative.
	if (normalizedPattern !== pattern) {
		return normalizedPattern;
	}

	// In mixed relative/absolute pattern sets, keep root-anchored literals cwd-relative.
	if (hasRelativePositivePattern) {
		return pattern.slice(1);
	}

	// Literal absolute patterns are treated as cwd-relative unless they clearly target the same absolute filesystem area as a positive absolute pattern seen so far.
	const negativeAbsolutePathPrefix = getStaticAbsolutePathPrefix(pattern);
	const preserveAsAbsolutePattern = negativeAbsolutePathPrefix !== undefined
		&& positiveAbsolutePathPrefixes.some(positiveAbsolutePathPrefix => absolutePrefixesMatch(positiveAbsolutePathPrefix, negativeAbsolutePathPrefix));

	return preserveAsAbsolutePattern ? pattern : pattern.slice(1);
};

export const bindFsMethod = (object, methodName) => {
	const method = object?.[methodName];
	return typeof method === 'function' ? method.bind(object) : undefined;
};

// The methods globby and fast-glob read a custom fs with. fast-glob copies the members the object owns over its own defaults, so a method on a prototype goes unseen, and a member left as `undefined` shadows the default.
const FILE_SYSTEM_METHODS = ['lstat', 'lstatSync', 'stat', 'statSync', 'readdir', 'readdirSync', 'readFile', 'readFileSync', 'realpath', 'realpathSync'];

/**
The custom fs as a plain object of the methods it offers, each bound to it, and nothing for one it does not offer, so the real one is used for that.

@param {unknown} fsImplementation - The `fs` option, as given.
@returns {object | undefined} The methods, or nothing when there is no custom fs.
*/
export const toSearchFileSystem = fsImplementation => {
	// A value that is not an object answers for nothing, which is what a missing `fs` means, and the real file system is read from then. Building an object on top of it would throw over the value itself rather than over the method that wanted it.
	if (!fsImplementation || typeof fsImplementation !== 'object') {
		return undefined;
	}

	const searchFileSystem = {};
	for (const name of FILE_SYSTEM_METHODS) {
		const method = bindFsMethod(fsImplementation, name);
		if (method) {
			searchFileSystem[name] = method;
		}
	}

	if (fsImplementation.promises) {
		searchFileSystem.promises = fsImplementation.promises;
	}

	return searchFileSystem;
};

// Keep the adapter's directory read overloads and methods. Fast-glob sends skipped reads through its normal completion path.
export const filterDirectoryReads = (fileSystem, mayRead) => {
	const {readdir = fs.readdir, readdirSync = fs.readdirSync} = fileSystem ?? {};
	return {
		...fileSystem,
		readdir(directory, ...arguments_) {
			if (!mayRead(directory)) {
				const callback = arguments_.at(-1);
				queueMicrotask(() => callback(null, []));
				return;
			}

			// eslint-disable-next-line n/prefer-promises/fs -- Fast-glob reads directories through a callback.
			readdir(directory, ...arguments_);
		},
		readdirSync(directory, ...arguments_) {
			return mayRead(directory) ? readdirSync(directory, ...arguments_) : [];
		},
	};
};

// Only used as a fallback for legacy fs implementations. A method that answers with a promise instead of calling back would leave `promisify` waiting for a callback that never comes, and the promise it returned would go unused, so the read would never settle.
export const promisifyFsMethod = (object, methodName) => {
	const bound = bindFsMethod(object, methodName);
	if (!bound) {
		return undefined;
	}

	return (...arguments_) => new Promise((resolve, reject) => {
		const result = bound(...arguments_, (error, value) => {
			if (error) {
				reject(error);
				return;
			}

			resolve(value);
		});

		if (typeof result?.then === 'function') {
			// Wait for a value instead of adopting the promise now, so an async callback method can supply its value or error even after its incidental Promise<void> resolves.
			// eslint-disable-next-line unicorn/prefer-then-catch -- A rejected source settles the callback without adding another promise reaction.
			result.then(value => {
				if (value !== undefined) {
					resolve(value);
				}
			}, reject);
		}
	});
};

export const normalizeDirectoryPatternForFastGlob = pattern => {
	if (!pattern.endsWith('/')) {
		return pattern;
	}

	const trimmedPattern = pattern.replace(/(?<!\/)\/+$/u, '');
	if (!trimmedPattern) {
		return '/**';
	}

	// Special case for '**/' to avoid producing '**/**/**'
	if (trimmedPattern === '**') {
		return '**/**';
	}

	const recursivePrefix = trimmedPattern.includes('/') ? '' : '**/';

	return `${recursivePrefix}${trimmedPattern}/**`;
};

/**
Extract the parent directory prefix from a pattern (e.g., '../' or '../../').

Note: Patterns should have trailing slash after '..' (e.g., '../foo' not '..foo'). The directoryToGlob function ensures this in the normal pipeline.

@param {string} pattern - The pattern to analyze.
@returns {string} The parent directory prefix, or empty string if none.
*/
export const getParentDirectoryPrefix = pattern => {
	const normalizedPattern = isNegativePattern(pattern) ? pattern.slice(1) : pattern;
	// A pattern that is nothing but `..` steps out of the cwd as well, and the directory expansion spells it `../**` before this runs, so a name that is not a path (`..foo`) is left alone.
	const match = normalizedPattern.match(/^(?:\.\.(?:\/|$))+/u);
	return match ? `${match[0].replace(/(?<!\/)\/+$/u, '')}/` : '';
};

/**
Adjust ignore patterns to match the relative base of the main patterns.

When patterns reference parent directories, ignore patterns starting with globstars need to be adjusted to match from the same base directory. This ensures intuitive behavior where ignore patterns work correctly with parent directory patterns.

This is analogous to how node-glob normalizes path prefixes (see node-glob issue #309) and how Rust ignore crate strips path prefixes before matching.

@param {string[]} patterns - The main glob patterns.
@param {string[]} ignorePatterns - The ignore patterns to adjust.
@returns {string[]} Adjusted ignore patterns.
*/
export const adjustIgnorePatternsForParentDirectories = (patterns, ignorePatterns) => {
	// Early exit for empty arrays
	if (patterns.length === 0 || ignorePatterns.length === 0) {
		return ignorePatterns;
	}

	// Get parent directory prefixes for all patterns (empty string if no prefix)
	const parentPrefixes = patterns.map(pattern => getParentDirectoryPrefix(pattern));

	// Check if all patterns have the same parent prefix
	const firstPrefix = parentPrefixes[0];
	if (!firstPrefix) {
		return ignorePatterns; // No parent directories in any pattern
	}

	const allSamePrefix = parentPrefixes.every(prefix => prefix === firstPrefix);
	if (!allSamePrefix) {
		return ignorePatterns; // Mixed bases - don't adjust
	}

	// Adjust ignore patterns that start with **/
	return ignorePatterns.map(pattern =>
		// Only adjust patterns starting with **/; they cannot already have a parent reference.
		pattern.startsWith('**/') ? firstPrefix + pattern : pattern,
	);
};

// A provided fs implementation comes before the real one at every step, so a legacy implementation that only offers a callback `stat` is still the one that answers for its own paths. Reaching for the real one first would report a repository the custom filesystem does not have. A `statSync` answers the same question, so a custom fs that offers only that one is asked too, the same as by the sync half.
const getCustomAsyncFsMethod = (fsImplementation, name) =>
	bindFsMethod(fsImplementation?.promises, name)
	?? promisifyFsMethod(fsImplementation, name)
	?? bindFsMethod(fsImplementation, `${name}Sync`);

const getAsyncFsMethod = (fsImplementation, name) => getCustomAsyncFsMethod(fsImplementation, name) ?? bindFsMethod(fs.promises, name);

// Keep native link metadata for paths on disk. A stat-only virtual adapter can still describe a path the real filesystem does not have.
const getFallbackAsyncLstat = stat => {
	const lstat = bindFsMethod(fs.promises, 'lstat');
	if (!stat) {
		return lstat;
	}

	return async filePath => {
		try {
			const stats = await lstat(filePath);
			if (stats.isSymbolicLink()) {
				return stats;
			}
		} catch (error) {
			if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
				throw error;
			}
		}

		return stat(filePath);
	};
};

// Fast-glob calls back for metadata even when our adapter offers a promise or sync method.
export const toAsyncSearchFileSystem = fsImplementation => {
	if (!fsImplementation) {
		return undefined;
	}

	// The walker already uses supplied callback methods. Keep them ahead of the promise or sync equivalents.
	const getSearchMethod = name => promisifyFsMethod(fsImplementation, name) ?? getCustomAsyncFsMethod(fsImplementation, name);
	const stat = getSearchMethod('stat');
	const lstat = getSearchMethod('lstat') ?? (stat && getFallbackAsyncLstat(stat));

	return {
		...fsImplementation,
		...(stat && {stat: callbackify(async filePath => stat(filePath))}),
		...(lstat && {lstat: callbackify(async filePath => lstat(filePath))}),
	};
};

// A provided fs implementation comes first and the real one answers for the method it does not offer, as in the async path above. Without that a custom fs that cannot `stat` left the sync predicate unable to find the repository, so it read none of the ignore files above the cwd that the async one reads, and the two answered the same question differently.
const getCustomSyncFsMethod = (fsImplementation, name) => bindFsMethod(fsImplementation, `${name}Sync`);

const getSyncFsMethod = (fsImplementation, name) => getCustomSyncFsMethod(fsImplementation, name) ?? bindFsMethod(fs, `${name}Sync`);

export const getAsyncRealpathMethod = fsImplementation => getAsyncFsMethod(fsImplementation, 'realpath');

export const getAsyncStatMethod = fsImplementation => getAsyncFsMethod(fsImplementation, 'stat');

export const getStatSyncMethod = fsImplementation => getSyncFsMethod(fsImplementation, 'stat');

// A provided fs implementation comes before the real one at every step, so a legacy implementation that only offers a callback `readFile` is still the one that answers. Reaching for the real one first would quietly read the ignore files from somewhere the caller never pointed at. A custom fs that offers only `readFileSync` is read with that, the same as by the sync half.
export const getReadFileMethod = fsImplementation => getAsyncFsMethod(fsImplementation, 'readFile');

export const getReadFileSyncMethod = fsImplementation => getSyncFsMethod(fsImplementation, 'readFile');

/**
The same methods for `lstat`, which reads a symbolic link itself rather than what it points at, so it can tell a link from a directory.

A custom fs that offers no `lstat` can describe paths in a virtual tree with `stat`. Use native `lstat` to identify symbolic links and custom `stat` for other entries.

@param {unknown} fsImplementation - The `fs` option, as given.
@returns {function(string): Promise<import('node:fs').Stats>} The selected bound method.
*/
export const getAsyncLstatMethod = fsImplementation =>
	getCustomAsyncFsMethod(fsImplementation, 'lstat')
	?? getFallbackAsyncLstat(getCustomAsyncFsMethod(fsImplementation, 'stat'));

// See `getAsyncLstatMethod`.
export const getLstatSyncMethod = fsImplementation => {
	const customLstat = getCustomSyncFsMethod(fsImplementation, 'lstat');
	if (customLstat) {
		return customLstat;
	}

	const lstat = bindFsMethod(fs, 'lstatSync');
	const stat = getCustomSyncFsMethod(fsImplementation, 'stat');
	if (!stat) {
		return lstat;
	}

	return filePath => {
		try {
			const stats = lstat(filePath);
			if (stats.isSymbolicLink()) {
				return stats;
			}
		} catch (error) {
			if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
				throw error;
			}
		}

		return stat(filePath);
	};
};

// Fast-glob starts exact-path searches with lstat, including in the sync walker.
export const toSyncSearchFileSystem = fsImplementation => !fsImplementation?.statSync || fsImplementation.lstatSync
	? fsImplementation
	: {...fsImplementation, lstatSync: getLstatSyncMethod(fsImplementation)};

const hasGitDirectory = stats => Boolean(stats?.isDirectory?.() || stats?.isFile?.());

const buildPathChain = (startPath, rootPath) => {
	const chain = [];
	let currentPath = startPath;

	chain.push(currentPath);

	while (currentPath !== rootPath) {
		const parentPath = path.dirname(currentPath);
		if (parentPath === currentPath) {
			break;
		}

		currentPath = parentPath;
		chain.push(currentPath);
	}

	return chain;
};

const findGitRootInChain = async (paths, statMethod) => {
	for (const directory of paths) {
		const gitPath = path.join(directory, '.git');

		try {
			const stats = await statMethod(gitPath); // eslint-disable-line no-await-in-loop
			if (hasGitDirectory(stats)) {
				return directory;
			}
		} catch {
			// Ignore errors and continue searching
		}
	}

	return undefined;
};

export const findGitRootSync = (cwd, fsImplementation) => {
	if (typeof cwd !== 'string') {
		throw new TypeError('cwd must be a string');
	}

	const statSyncMethod = getStatSyncMethod(fsImplementation);

	// The caller resolves the cwd once before searching for ignore sources, so a cwd reached through a symbolic link starts the walk at the directory behind it. Otherwise the git directory found is the link's own `.git`, which is the same directory by another name, and a `gitdir:` condition written with the real path never matches it.
	const currentPath = path.resolve(cwd);
	const {root} = path.parse(currentPath);
	const chain = buildPathChain(currentPath, root);

	for (const directory of chain) {
		const gitPath = path.join(directory, '.git');
		try {
			const stats = statSyncMethod(gitPath);
			if (hasGitDirectory(stats)) {
				return directory;
			}
		} catch {
			// Ignore errors and continue searching
		}
	}

	return undefined;
};

/**
Find the git root directory by searching upward for a .git directory.

@param {string} cwd - The directory to start searching from.
@param {object} [fsImplementation] - Optional fs implementation.
@returns {Promise<string|undefined>} The git root directory path, or undefined if not found.
*/
export const findGitRoot = async (cwd, fsImplementation) => {
	if (typeof cwd !== 'string') {
		throw new TypeError('cwd must be a string');
	}

	const statMethod = getAsyncStatMethod(fsImplementation);

	// See the note in `findGitRootSync`.
	const currentPath = path.resolve(cwd);
	const {root} = path.parse(currentPath);
	const chain = buildPathChain(currentPath, root);

	return findGitRootInChain(chain, statMethod);
};

/**
Get paths to all .gitignore files from git root to cwd (inclusive).

@param {string} gitRoot - The git root directory.
@param {string} cwd - The current working directory.
@returns {string[]} Array of .gitignore file paths to search for.
*/
export const getParentGitignorePaths = (gitRoot, cwd) => {
	if (gitRoot && typeof gitRoot !== 'string') {
		throw new TypeError('gitRoot must be a string or undefined');
	}

	if (typeof cwd !== 'string') {
		throw new TypeError('cwd must be a string');
	}

	// If no gitRoot provided, return empty array
	if (!gitRoot) {
		return [];
	}

	const resolvedGitRoot = path.resolve(gitRoot);
	const resolvedCwd = path.resolve(cwd);
	if (resolvedCwd !== resolvedGitRoot && !isPathInside(resolvedCwd, resolvedGitRoot)) {
		return [];
	}

	const chain = buildPathChain(resolvedCwd, resolvedGitRoot);

	return chain.toReversed()
		.map(directory => path.join(directory, '.gitignore'));
};

// The wildcards gitignore itself understands, when not escaped. Other characters micromatch treats as syntax ((){}, extglobs, alternation) are literal in gitignore.
const GITIGNORE_WILDCARDS = /(?<!\\)[*?[]/u;

const hasGitignoreWildcards = value => GITIGNORE_WILDCARDS.test(value);

// Characters micromatch reads as syntax where gitignore does not. A glob rule containing them cannot be translated, and backslash escapes inside a glob cannot be safely carried through the path handling below, so such rules are left to the predicate.
const MICROMATCH_ONLY_SYNTAX = /[()\\{|}]/u;

// What stops a rule from being translated into a pattern to skip with. On top of the characters above, which are literal in gitignore and syntax to fast-glob, a character class is syntax in both but fast-glob reads `[bc]` as the class and as the literal brackets at once, so a rule carrying one would skip a directory the rule does not exclude. A `?` is one byte in git and one character in a pattern, and one character outside ASCII is more than one byte, so `?` skipped the directory `é` and everything in it, where git has `?` naming a name of one ASCII character and nothing else.
const UNTRANSLATABLE_SYNTAX = /[()?[\\\]{|}]/u;

// In gitignore, `\x` means the literal character x.
const unescapeGitignorePattern = value => value.replaceAll(/\\(?<character>.)/gu, '$<character>');

/**
Use one private-use code point for each non-ASCII UTF-8 byte. This lets the matcher count bytes and fold only ASCII case, as Git does.

@param {string} value - A rule or path to match.
@returns {string} The byte representation for the ignore matcher.
*/
export const toIgnoreMatcherText = value => value.replaceAll(/\P{ASCII}+/gu, characters => Array.from(Buffer.from(characters), byte => String.fromCodePoint(0xE0_00 + byte)).join(''));

/**
Prepare one rule for the matcher. Keep a trailing carriage return that survived the line-ending removal literal when the matcher trims the rule again.

@param {string} rule - One ignore rule.
@returns {string} The rule to add to the matcher.
*/
export const toIgnoreMatcherRule = rule => {
	const preserved = rule.replace(/(?<!\\)(?<backslashes>\\*)\r$/u, (match, backslashes) => backslashes.slice(0, backslashes.length - (backslashes.length % 2)) + '[\r]');
	return toIgnoreMatcherText(preserved);
};

// Turn gitignore-literal text into fast-glob-literal text, so characters like `+(` cannot be misread as micromatch syntax.
const toLiteralPattern = value => fastGlob.escapePath(unescapeGitignorePattern(value));

const finalSegment = value => value.replace(/(?<!\/)\/+$/u, '').split('/').pop();

// A fragment of rule text is not a rule on its own: `#name` would open a comment and `!name` a negation, both of which stop naming anything. Escape the leading character so the fragment keeps naming what it did inside the rule it came from.
const toStandaloneRule = value => value.replace(/^(?<character>[!#])/u, String.raw`\$<character>`);

/**
The real path of a directory, when it has one. A path that cannot be read is used as given.

@param {string} filePath - The path to resolve.
@param {object} [fsImplementation] - The adapter that can resolve the directory.
@returns {string} The real path, or the one given when it cannot be resolved.
*/
export const resolveCwd = (filePath, fsImplementation) => {
	try {
		return (bindFsMethod(fsImplementation, 'realpathSync') ?? bindFsMethod(fs, 'realpathSync'))(filePath);
	} catch {
		return filePath;
	}
};

export const resolveCwdAsync = async (filePath, fsImplementation) => {
	try {
		return await getAsyncRealpathMethod(fsImplementation)(filePath);
	} catch {
		return filePath;
	}
};

// A name that merely starts with two dots is not the parent directory: `...` and `..x` are names like any other, and only `..` itself and a path that steps out of the cwd with `../` are outside it.
const isInsideCwd = relativePath => relativePath !== ''
	&& relativePath !== '..'
	&& !relativePath.startsWith('../')
	&& !path.isAbsolute(relativePath);

// A rule that names no path of its own reaches the cwd and everything below it when its ignore file sits in the cwd or in a directory above it, and nothing at all when the file sits anywhere else: what such a rule names lies entirely outside, so nothing here may be skipped because of it. `anchorToCwd` answers the same question for a rule that does name a path, and the two have to agree.
const prefixForRule = (directory, cwd) => {
	const relativeDirectory = toPosixPath(path.relative(cwd, directory));

	// A backslash is an ordinary character of a name and an escape in a pattern, and `fastGlob.escapePath` leaves it as it is, so a directory holding one cannot be spelled as a pattern: `a\(b` would also name `a(b`.
	if (relativeDirectory.includes('\\')) {
		return undefined;
	}

	// An ignore file below the cwd keeps its place in the pattern, so the rule names what it named there and not something of the same name at another depth.
	if (isInsideCwd(relativeDirectory)) {
		return `${fastGlob.escapePath(relativeDirectory)}/`;
	}

	const fromDirectory = toPosixPath(path.relative(directory, cwd));
	return relativeDirectory === '' || isInsideCwd(fromDirectory) ? '' : undefined;
};

/**
Resolve a pattern anchored at the directory of its ignore file into a cwd-relative one.

The directory of an ignore file below the cwd is a name, not a pattern, so a glob is joined to it spelled out, or the prune for the rule `/x*.js` in `[b]/.gitignore` also reached `b/x1.js`. From an ignore file at or above the cwd only rule text is left of the path. A literal body is returned unescaped, as the path it names.

@param {string} directory - Directory of the ignore file that declared the rule.
@param {string} body - The rule body, relative to that directory.
@param {string} cwd - Directory the glob runs from.
@param {boolean} isGlob - Whether the body holds a wildcard.
@returns {string|undefined} The cwd-relative pattern, or undefined when it targets something outside the cwd.
*/
const anchorToCwd = (directory, body, cwd, isGlob) => {
	const prefix = prefixForRule(directory, cwd);
	if (prefix === undefined) {
		return undefined;
	}

	if (isGlob && prefix !== '') {
		return prefix + body;
	}

	const target = path.join(directory, isGlob ? body : unescapeGitignorePattern(body));
	const relativePath = toPosixPath(path.relative(cwd, target));
	return isInsideCwd(relativePath) ? relativePath : undefined;
};

// Whether a rule has a readable form is a property of the rule, and asking is what builds the regular expression, which is the expensive part of it: an ignore file with a few thousand rules paid for every one of them again on every call. The answers are held per rule text, and the holding is emptied once it outgrows what one set of rules can need, so a process that globs a great many repositories in a row does not keep them all.
const MAXIMUM_CACHED_RULES = 10_000;
const readableRules = new Map();

/**
Whether the matcher can turn a rule into a regular expression.

It builds one the first time it reads a rule, so a rule it cannot would throw part way through a glob. Git ignores such a rule, and a rule that names no path cannot exclude anything either.

@param {string} rule - A rule in gitignore syntax.
@returns {boolean} Whether the rule has a readable form.
*/
export const canReadRule = rule => {
	const readable = readableRules.get(rule);
	if (readable !== undefined) {
		return readable;
	}

	let canRead;
	try {
		// Reading a rule is what makes the matcher build its regular expression, and the matcher only reads a rule that negates when the question needs it, so the question has to be the one the search asks. `ignores()` asks one that a rule negating is skipped for while nothing is ignored, which read nothing at all: a rule whose expression cannot be built passed this and then threw part way through the search, where dropping it here is what git does with it.
		gitIgnore().add([rule]).test('globby');
		canRead = true;
	} catch {
		canRead = false;
	}

	if (readableRules.size >= MAXIMUM_CACHED_RULES) {
		readableRules.clear();
	}

	readableRules.set(rule, canRead);
	return canRead;
};

// Compare names with the `ignore` package instead of guessing from the syntax, since it is the same engine the predicate uses for the real decision.
const createNameComparer = () => {
	const nameMatchers = new Map();
	const matchesName = (pattern, name) => {
		// The name is rule text, not a path: in gitignore `\#foo` names the file `#foo`. `Ignore#ignores()` only accepts a `path.relative()`d string and throws otherwise, so unescape first and treat whatever it still rejects (`.`, `..`, anything anchored) as a possible match.
		const namePath = unescapeGitignorePattern(name);
		if (!isPathValid(namePath)) {
			return true;
		}

		const standaloneRule = toIgnoreMatcherRule(toStandaloneRule(pattern));

		let nameMatcher = nameMatchers.get(standaloneRule);
		if (!nameMatcher) {
			// A rule with no readable form names no path to compare against, so the name is treated as one the rule might name, which leaves the pruning on the safe side.
			if (!canReadRule(standaloneRule)) {
				return true;
			}

			nameMatcher = gitIgnore().add([standaloneRule]);
			nameMatchers.set(standaloneRule, nameMatcher);
		}

		return nameMatcher.ignores(namePath);
	};

	// A negation can only re-include the excluded path itself; nothing below it can be re-included once the directory is excluded. Two globs cannot be compared this way, so treat them as a possible match.
	return (pattern, name) => {
		// These comparisons include fast-glob patterns. Its wildcards count characters, while Git's count bytes.
		if (
			/\P{ASCII}/u.test(pattern)
			|| /\P{ASCII}/u.test(name)
			|| (hasGitignoreWildcards(pattern) && hasGitignoreWildcards(name))
		) {
			return true;
		}

		return hasGitignoreWildcards(name) ? matchesName(name, pattern) : matchesName(pattern, name);
	};
};

// Only a plain final segment can be compared without interpreting the whole rule. A separator can occur inside a bracket expression, and trailing whitespace or a quoted separator can change which name is compared. Keep pruning conservative for those rules. A space inside a name is unambiguous, so a negation like `!My Folder/` can still be compared.
const NOT_A_PLAIN_NAME = /\[|\\(?:\\|\s)|\s\/*$/u;
const getNegationFinalSegments = rules => rules
	.filter(rule => isNegativePattern(rule.pattern))
	.map(rule => NOT_A_PLAIN_NAME.test(rule.pattern) ? '*' : finalSegment(rule.pattern.slice(1)))
	.filter(Boolean);

/**
Check whether any negation in the given rules could re-include a path with one of the given names.

Used after the pruned ignore-file search: a negation found by that search can re-include a directory the prune patterns skipped, which means ignore files inside it were never discovered.

@param {Array<{pattern: string, directory: string}>} rules - Raw ignore-file lines and the directory of the ignore file that declared them.
@param {string[]} names - The guard names returned by `buildPrunePatternsAndGuards`.
@returns {boolean} Whether a negation could name one of them.
*/
export const negationsCouldRescue = (rules, names) => {
	if (names.length === 0) {
		return false;
	}

	const couldNameTheSamePath = createNameComparer();
	return getNegationFinalSegments(rules).some(negation => names.some(name => couldNameTheSamePath(name, negation)));
};

// Brace groups are expanded before the patterns are matched, so every alternative has to be checked on its own: `{**/.gitignore,dist}` names an ignore file even though the text it ends in, `dist}`, names nothing. `generateTasks()` is the only public fast-glob API that hands the expanded alternatives back as text, and it also leaves escaped braces alone.
const expandBraceGroups = pattern => {
	// Skipping the call also keeps the patterns `generateTasks()` rejects, such as an empty one, out of it.
	if (!pattern.includes('{')) {
		return [pattern];
	}

	// A pattern that yields no task, such as a negated one, has no alternatives to check, so fall back to the pattern as written rather than to nothing.
	const expandedPatterns = fastGlob.generateTasks(pattern).flatMap(task => task.patterns);
	return expandedPatterns.length > 0 ? expandedPatterns : [pattern];
};

// The names a search for ignore files looks for, such as `.gitignore` for the `gitignore` option, or whatever `ignoreFiles` asked for. Only the final segment can name a file; the rest of a search pattern says where to look.
const getIgnoreFileNames = expandedSearchPatterns => expandedSearchPatterns.map(pattern => finalSegment(pattern)).filter(Boolean);

/**
Drop the `ignore` patterns that could exclude an ignore file from the search that looks for them.

`ignore` excludes paths from the results, while the ignore files decide what is ignored, so it must never be able to hide one of them. See https://github.com/sindresorhus/globby/issues/281

The rest are normally kept unchanged, so that unreadable or unwanted directories are still skipped while searching. Advanced micromatch syntax in the directory portion makes filename comparison unreliable, so optional pruning is disabled for that rare pattern shape. See https://github.com/sindresorhus/globby/pull/259

A pattern that names a directory is safe to keep even when that directory holds an ignore file: nothing inside an excluded directory ends up in the results either. Only the final segment can name the ignore file itself, and a trailing `/**` does not protect it, since fast-glob matches `foo/**` against `foo` as well.

@param {string[]} ignorePatterns - The `ignore` option, as an array.
@param {string[]} searchPatterns - The patterns the ignore files are searched with.
@returns {string[]} The patterns that are left, to be used as the `ignore` option of that search.
*/
export const convertIgnorePatternsForIgnoreFileSearch = (ignorePatterns, searchPatterns) => {
	if (ignorePatterns.length === 0) {
		return ignorePatterns;
	}

	const couldNameTheSamePath = createNameComparer();
	const expandedSearchPatterns = searchPatterns.flatMap(pattern => expandBraceGroups(pattern));

	// Filename comparison is not reliable when micromatch-only syntax appears in the directory part, so skip this optional pruning for that rare pattern shape.
	if (expandedSearchPatterns.some(pattern => MICROMATCH_ONLY_SYNTAX.test(pattern.slice(0, pattern.lastIndexOf('/') + 1)))) {
		return [];
	}

	const ignoreFileNames = getIgnoreFileNames(expandedSearchPatterns);

	const couldNameAnIgnoreFile = pattern => {
		// A trailing `/**` excludes the contents of the directory it names, so only that name is left to compare. A wildcard final segment, as in `src/*`, still compares as one: it does not skip `src`, so the search walks in and would then throw the `.gitignore` it finds away.
		const name = finalSegment(pattern.replace(/\/\*\*$/u, ''));

		// Nothing left to compare means the pattern names no path of its own, as with `/`. Treat it as a possible match, since keeping it can only cost a missed ignore file. The same goes for micromatch syntax the comparison below cannot read, such as the extglob in `+(.gitignore)`.
		if (!name || MICROMATCH_ONLY_SYNTAX.test(name)) {
			return true;
		}

		return ignoreFileNames.some(ignoreFileName => MICROMATCH_ONLY_SYNTAX.test(ignoreFileName)
			? hasGitignoreWildcards(name) || micromatch.isMatch(unescapeGitignorePattern(name), ignoreFileName, {dot: true, nocase: true})
			: couldNameTheSamePath(name, ignoreFileName));
	};

	// A pattern that steps out of the cwd names nothing the search walks, and it could name an ignore file above the cwd, which is found by its path from the cwd.
	return ignorePatterns.filter(pattern => !path.posix.normalize(pattern).startsWith('../') && expandBraceGroups(pattern).every(expanded => !couldNameAnIgnoreFile(expanded)));
};

// A rule of nothing but globstars, ending in a separator. Git reads it as naming every directory below the ignore file, which the matcher mirrors in `applyBaseToPattern`; the directory that holds the ignore file is not one of them. Without the trailing slash the rule also names the files at every depth, which is a different rule and the matcher reads it as such.
export const EVERY_DIRECTORY_BELOW = /^(?:\*\*\/)+$/u;

/**
Whether a path is a directory. A path that cannot be read is not one.

@param {string} absolutePath - The path to check.
@param {function(string): import('node:fs').Stats} statSyncMethod - The bound `statSync` implementation.
@returns {boolean} Whether the path is a directory.
*/
const checkDirectory = (absolutePath, statSyncMethod) => {
	try {
		return Boolean(statSyncMethod(absolutePath)?.isDirectory());
	} catch {
		return false;
	}
};

// Whether the matcher ignores a path in every form that a prune for it can match. A rule with no trailing slash is handed to fast-glob as the path itself, which it matches against a file as well as a directory, so both forms have to be ignored for skipping it to be right: a negation can re-include the file while the directory stays excluded.
const isIgnoredInEveryForm = (matcher, targetPath, isDirectoryPattern) =>
	matcher(targetPath + path.sep).ignored && (isDirectoryPattern || matcher(targetPath).ignored);

// Compute the prune pattern for a single rule, or undefined when the rule cannot be skipped safely. The returned object also carries the guard name (if any) whose skipping relies on the rule set being complete.
/**
The fast-glob ignore patterns for a rule, given the cwd-relative value it names.

A trailing slash makes the rule name a directory, but a glob cannot tell a directory from a file: `X/**` also matches a file called `X`, which such a rule says nothing about.

@param {string} value - The value the rule names, relative to the cwd.
@param {boolean} isDirectoryPattern - Whether the rule ends in a slash, and so names a directory.
@param {boolean} searchesForIgnoreFiles - Whether the patterns only serve the search for ignore files.
@returns {string[]} The patterns to hand to fast-glob.
*/
const toFastGlobPatterns = (value, isDirectoryPattern, searchesForIgnoreFiles) => {
	// The leading slash stops the normalizer from prefixing `**/`; the passed value already encodes the depth, and an extra `**/` would un-anchor an anchored rule.
	const toFastGlob = pattern =>
		normalizeDirectoryPatternForFastGlob(`/${pattern}${isDirectoryPattern ? '/' : ''}`).replace(/^\//u, '');

	// When the prune only serves the search for ignore files, a file called `X` can never be one of the files being looked for, so the directory is still skipped whole.
	if (!isDirectoryPattern || searchesForIgnoreFiles) {
		return [toFastGlob(value)];
	}

	// Otherwise the contents of `X` are named, which no same-named file can match. A base ending in `**` already spans every depth, so its contents are the two levels below it rather than everything a `**` would also collapse onto the top-level files.
	const base = toFastGlob(value).replace(/\/\*\*$/u, '');
	return base.endsWith('**') ? [`${base}/*/*`] : [`${base}/*`, `${base}/*/**`];
};

// A rule that ends in a separator names a directory, and so does one that ends in `/**`: `X/**` names everything inside the directory X and not X itself, so it prunes the contents the same way. Handed over as it stands, fast-glob matches `X/**` against a file called X as well, which would skip a file the rule says nothing about.
const NAMES_DIRECTORY_CONTENTS = /\/(?:\*\*)?$/u;

// A rule that names one path with no wildcard could be naming a file, and a pattern for a file skips no traversal at all, so it is only worth building when that path is a directory. A trailing slash already says the rule names a directory, and a glob cannot be looked up before it has been walked.
const isKnownNonDirectory = (target, isGlob, isDirectoryPattern, isDirectoryPath) => isGlob || isDirectoryPattern ? false : !isDirectoryPath(target);

// A leading `**/` is gitignore's explicit spelling of "match at any depth"; for a single trailing segment it is identical to the bare name (`**/foo` == `foo`). Dropping it lets such a rule take the any-depth branch rather than be treated as an anchored glob.
const withoutAnyDepthPrefix = clean =>
	clean.startsWith('**/') && !clean.slice(3).includes('/') ? clean.slice(3) : clean;

// The patterns for a rule of nothing but globstars, which names the directories below the ignore file and, without a trailing slash, the files at every depth as well. Neither names the directory that holds the ignore file, and a pattern built from the globstars would.
const everyDirectoryPrune = ({directory, cwd, isDirectoryPattern, canSkipAtAnyDepth, searchesForIgnoreFiles}) => {
	if (!canSkipAtAnyDepth('**')) {
		return undefined;
	}

	const prefix = prefixForRule(directory, cwd);
	if (prefix === undefined) {
		return undefined;
	}

	return isDirectoryPattern
		? toFastGlobPatterns(`${prefix}*/`, true, searchesForIgnoreFiles)
		: [`${prefix}*`, `${prefix}*/**`];
};

// A `!` in a rule is a character of the name the rule names, since a rule that negates never reaches here. The search reads a `!` at the start of a pattern as the negation that re-includes what the rest of it names, so the pattern built for the rule `!*` pruned every path rather than the names beginning with `!`, and the glob came back with nothing in it. Escaping the sign says what the rule says, and it is the only place a pattern can open with one, the rules having been read.
const escapeLeadingNegation = pattern => pattern.startsWith('!') ? `\\${pattern}` : pattern;

const getRulePrune = ({pattern, directory}, {cwd, matcher, isDirectoryPath, hasNegations, canSkipAtAnyDepth, canMatchIgnoreFile, gitignoreOnlySearch, searchesForIgnoreFiles}) => {
	if (isNegativePattern(pattern)) {
		return undefined;
	}

	const clean = pattern.replace(/(?<!\/)\/+$/u, '');
	if (!clean) {
		return undefined;
	}

	const isDirectoryPattern = NAMES_DIRECTORY_CONTENTS.test(pattern);

	const body = withoutAnyDepthPrefix(clean);

	if (canMatchIgnoreFile(finalSegment(body))) {
		// Contents-only rules such as `foo/*` still allow traversal to `foo/.gitignore`, so the ignore-file search must read it before pruning foo's contents.
		return undefined;
	}

	// A rule that cannot be turned into a pattern the matcher reads the same way is left to the filter. A glob carrying syntax only the pattern language understands is one. A name that still carries a backslash once the rule has been read is one too: a backslash is an ordinary character in a file name and an escape character in a pattern, and `fastGlob.escapePath` leaves it as it is, so a name of one backslash and a name of two spelled the same pattern and the prune for one excluded the other, while a run of four left the matcher in a loop that never returns.
	const isGlob = hasGitignoreWildcards(body);
	if (isGlob ? UNTRANSLATABLE_SYNTAX.test(body) : unescapeGitignorePattern(body).includes('\\')) {
		return undefined;
	}

	// A rule of nothing but globstars names every directory below the ignore file, and the trailing slash, already dropped above, is what says whether the files at every depth go with them. The matcher reads it the same way, and neither naming reaches the directory that holds the ignore file, where a pattern built from the globstars would. So it is the contents of each of those directories that is pruned.
	if (body === '**') {
		const patterns = everyDirectoryPrune({
			directory, cwd, isDirectoryPattern, canSkipAtAnyDepth, searchesForIgnoreFiles,
		});
		return patterns && {patterns, guardName: body};
	}

	// No separator: matches at any depth below the ignore file that declared it.
	if (!body.includes('/') && canSkipAtAnyDepth(body)) {
		const prefix = prefixForRule(directory, cwd);
		return prefix === undefined ? undefined : {patterns: toFastGlobPatterns(`${prefix}**/${isGlob ? body : toLiteralPattern(body)}`, isDirectoryPattern, searchesForIgnoreFiles), guardName: body};
	}

	// Otherwise fall back to the single occurrence beside the ignore file, which names a concrete path that the matcher can verify directly.
	const anchoredBody = body.replace(/^\//u, '');
	const target = anchorToCwd(directory, anchoredBody, cwd, isGlob);
	if (target === undefined || isKnownNonDirectory(path.resolve(cwd, target), isGlob, isDirectoryPattern, isDirectoryPath)) {
		return undefined;
	}

	// The guard name is compared against negations as rule text, so it has to keep the escapes the rule was written with; the target has already lost them.
	const guardName = finalSegment(anchoredBody);

	if (isGlob) {
		// A glob does not name a concrete path, so the matcher cannot confirm it is ignored.
		return hasNegations
			? undefined
			: {patterns: toFastGlobPatterns(target, isDirectoryPattern, searchesForIgnoreFiles), guardName};
	}

	const absoluteTarget = path.resolve(cwd, target);
	if (!isIgnoredInEveryForm(matcher, absoluteTarget, isDirectoryPattern)) {
		return undefined;
	}

	// A direct child of the cwd can only be re-included by a rule at or above the cwd, and in a pure gitignore search those rules are all known already. A deeper target has intermediate directories whose ignore files may not have been read yet.
	const needsGuard = !gitignoreOnlySearch || target.includes('/');
	return {
		patterns: toFastGlobPatterns(fastGlob.escapePath(target), isDirectoryPattern, searchesForIgnoreFiles),
		guardName: needsGuard ? guardName : undefined,
	};
};

/**
Build the ignore patterns handed to fast-glob so it can skip ignored directories while traversing.

The authoritative filter is always the predicate, so these patterns only ever need to be safe: skipping something the predicate would have kept loses files, while skipping less than possible merely costs time. Two facts from the gitignore spec make aggressive skipping safe anyway:

- "It is not possible to re-include a file if a parent directory of that file is excluded.". So a directory that is still ignored once every negation has been applied can be skipped whole.
- A pattern with no separator matches at any depth below its own ignore file, and one with a separator is anchored to that file's directory. Working from the raw rules - rather than from patterns already rebased onto some other directory - keeps that distinction intact, which is what lets this work from a subdirectory of the repository too.

The returned guard names are the directory names whose skipping relies on the given rules being complete. A caller working from a partial rule set (the ignore-file search) must watch for later negations that could name one of them; see `negationsCouldRescue`.

@param {Array<{pattern: string, directory: string}>} rules - Raw ignore-file lines and the directory of the ignore file that declared them.
@param {function(string): {ignored: boolean}} matcher - The authoritative gitignore matcher.
@param {string} cwd - Directory the glob runs from.
@param {object} [options] - The discovery and path resolution settings.
@param {boolean} [options.gitignoreOnlySearch] - Whether the rule set can only grow through nested `.gitignore` files.
@param {string[]} [options.ignoreFileSearchPatterns] - When non-empty, prunes only serve the search for these ignore files, whose names no prune may skip and a directory rule cannot collide with.
@param {object} [options.fs] - Optional fs implementation, used to see whether a rule that names a single path names a directory.
@param {boolean} [options.baseNameMatch] - The `baseNameMatch` option of the search, which fast-glob applies to the prunes too, so none is built.
@returns {{patterns: string[], guardNames: string[]}} Patterns safe to pass to fast-glob, and the names their safety depends on.
*/
export const buildPrunePatternsAndGuards = (rules, matcher, cwd, {
	gitignoreOnlySearch = false,
	ignoreFileSearchPatterns = [],
	fs: fsImplementation,
	baseNameMatch = false,
} = {}) => {
	// With `baseNameMatch`, fast-glob matches a prune of no separator against the name at every depth, so a prune for a rule anchored to the cwd would reach deeper than the rule.
	if (baseNameMatch || !matcher || !cwd || !rules || rules.length === 0) {
		return {patterns: [], guardNames: []};
	}

	// A pattern that names one path and no wildcard can only let the search skip a directory when that path is a directory. Checking that here, before the matcher is asked about the rule, keeps a long list of file rules from costing a matcher call each: the matcher scans every rule for every path it is given, so the rules that name files used to make reading a large .gitignore quadratic.
	const statSyncMethod = getStatSyncMethod(fsImplementation);
	const directoryCache = new Map();
	const isDirectoryPath = absolutePath => {
		let isDirectory = directoryCache.get(absolutePath);
		if (isDirectory === undefined) {
			isDirectory = checkDirectory(absolutePath, statSyncMethod);
			directoryCache.set(absolutePath, isDirectory);
		}

		return isDirectory;
	};

	const negationNames = getNegationFinalSegments(rules);
	const ignoreFileNames = getIgnoreFileNames(ignoreFileSearchPatterns.flatMap(pattern => expandBraceGroups(pattern)));
	const couldNameTheSamePath = createNameComparer();
	// The ignore files are searched for from the directory the cwd really is in, so the rules carry directories on that path. The patterns built from them are matched against the paths the search returns, which are relative to the same directory, so it is the one to read them against. Left unresolved, a cwd reached through a symbolic link puts every rule's directory outside it, and the patterns lose the directory they belong to and reach the whole tree instead.
	const context = {
		cwd: resolveCwd(cwd, fsImplementation),
		matcher,
		isDirectoryPath,
		hasNegations: negationNames.length > 0,
		canSkipAtAnyDepth: pattern => negationNames.every(name => !couldNameTheSamePath(pattern, name)),
		// An ignore file a rule could name is still searched for, or its own rules never apply. A name the comparison cannot read, such as the extglob in `+(.npmignore)`, is one a rule could name.
		canMatchIgnoreFile: pattern => ignoreFileNames.some(name => MICROMATCH_ONLY_SYNTAX.test(name) || couldNameTheSamePath(pattern, name)),
		gitignoreOnlySearch,
		searchesForIgnoreFiles: ignoreFileSearchPatterns.length > 0,
	};

	const patterns = [];
	const guardNames = [];

	for (const rule of rules) {
		const prune = getRulePrune(rule, context);
		if (!prune) {
			continue;
		}

		patterns.push(...prune.patterns.map(pattern => escapeLeadingNegation(pattern)));
		if (prune.guardName !== undefined) {
			guardNames.push(prune.guardName);
		}
	}

	// The same rule can be declared by more than one file, and the same directory by more than one rule. fast-glob compiles every pattern it is given, so each is kept once.
	return {patterns: [...new Set(patterns)], guardNames: [...new Set(guardNames)]};
};

