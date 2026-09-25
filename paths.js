import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import fastGlob from 'fast-glob';
import {
	bindFsMethod,
	checkCwdOptionAsync,
	escapeLiteralPatternText,
	expandBraces,
	getAsyncLstatMethod,
	getAsyncRealpathMethod,
	getAsyncStatMethod,
	isNegativeGlob,
	normalizeCwdOption,
	toPatternsArray,
	toPosixPath,
	toAsyncSearchFileSystem,
	toSearchFileSystem,
	unescapePath,
} from './utilities.js';

const globOptions = {braceExpansion: false, onlyFiles: false};
const removeCurrentPrefix = pattern => pattern.replace(/^(?:\.\/+)+/u, '') || '.';
const asFileSystemPath = (cwd, filePath) => path.isAbsolute(filePath) ? filePath : `${cwd}/${filePath}`;
const isMissing = error => error.code === 'ENOENT' || error.code === 'ENOTDIR';

const maskEscapes = pattern => pattern.replaceAll(/\\[^/]/gu, 'a');
const hasPatternSyntax = segment => /[*?]/u.test(maskEscapes(segment));

// Keep `..` because the filesystem resolves it after following symbolic links.
const resultKey = filePath => {
	const {root} = path.parse(filePath);
	const normalizedRoot = path.isAbsolute(root) ? toPosixPath(path.normalize(root)) : root;
	const segments = filePath.slice(root.length).split('/').filter(segment => segment !== '' && segment !== '.');
	return normalizedRoot + segments.join('/');
};

const toMatcherPattern = pattern => {
	const escaped = escapeLiteralPatternText(pattern);
	const masked = maskEscapes(escaped);
	if (masked.includes('[') || masked.includes(']')) {
		throw new Error('Escape literal brackets. Bracket classes are not supported.');
	}

	if (/[!*+?@]\(|\([^()|]*\|[^()]*\)/u.test(masked)) {
		throw new Error('Extglobs and regular expression groups are not supported.');
	}

	return escaped.replaceAll(/\\[^/]|[$()+^{|}]/gu, text => text.startsWith('\\') ? text : `\\${text}`);
};

const searchOptions = (fsImplementation, options) => ({
	...globOptions,
	dot: options.dot,
	followSymbolicLinks: options.followSymbolicLinks,
	suppressErrors: options.suppressErrors,
	throwErrorOnBrokenSymbolicLink: !options.suppressErrors,
	fs: Object.fromEntries(['readdir', 'lstat', 'stat'].map(name => {
		const method = fsImplementation?.[name] ?? bindFsMethod(fs, name);
		return [name, (...arguments_) => {
			const callback = arguments_.pop();
			const done = (error, result) => {
				// Fast-glob only treats ENOENT as an absent entry.
				callback(error?.code === 'ENOTDIR' ? {...error, code: 'ENOENT'} : error, result);
			};

			method(...arguments_, (error, result) => {
				// A missing target leaves a dangling link. Other stat errors should reach the walker.
				if (name === 'stat' && error && isMissing(error) && !options.suppressErrors) {
					const lstat = fsImplementation?.lstat ?? bindFsMethod(fs, 'lstat');
					lstat(...arguments_, done);
					return;
				}

				done(error, result);
			});
		}];
	})),
});

/**
Search for paths matching positive glob patterns. Returns a `Promise<string[]>` of files, directories, and symbolic links.

Supports `*`, `**`, `?`, and brace expansion. Extglobs, bracket classes, and regular expression groups are rejected. Escape brackets to match them literally. A leading bang names a literal `!`. Plain directory patterns match the directory itself. A trailing `/**` can also match its base, provided the base is a directory. Ignore options belong to `globby()`.

The filesystem resolves `..` in literal path prefixes. Put any `..` segments before glob syntax. On Unix, use literal patterns for paths whose search directory contains a backslash. Missing paths and non-directory search bases are skipped. Other filesystem errors are reported unless `suppressErrors` is enabled.

Repeated separators, trailing separators, and `.` segments do not cause duplicate matches. The first spelling is returned. Paths that differ by `..`, symbolic links, or absolute versus relative spelling can still produce separate matches.

Supports `cwd`, `dot`, `followSymbolicLinks`, `fs`, and `suppressErrors`.

@param {string | readonly string[]} patterns - Paths and positive glob patterns to match.
@param {Pick<import('./index.js').GlobbyOptions, 'cwd' | 'dot' | 'followSymbolicLinks' | 'fs' | 'suppressErrors'>} [options] - Search settings.
@example
```
import {globPaths} from './paths.js';

const paths = await globPaths(['images/*.{jpg,png}', './!draft.txt'], {
	followSymbolicLinks: false,
});
```
*/
export async function globPaths(patterns, options = {}) {
	const cwd = normalizeCwdOption(options.cwd) ?? process.cwd();
	const fsImplementation = toSearchFileSystem(options.fs);
	await checkCwdOptionAsync(cwd, fsImplementation);

	const {suppressErrors} = options;
	const search = searchOptions(toAsyncSearchFileSystem(fsImplementation), options);
	const lstat = getAsyncLstatMethod(fsImplementation);
	const stat = getAsyncStatMethod(fsImplementation);
	const realpath = getAsyncRealpathMethod(fsImplementation);
	const groups = new Map();
	const literals = [];
	const expanded = new Set(toPatternsArray(patterns).flatMap(pattern => expandBraces(pattern)).map(pattern => removeCurrentPrefix(pattern)));

	const readPath = async (method, filePath) => {
		try {
			return await method(filePath);
		} catch (error) {
			if (suppressErrors || isMissing(error)) {
				return undefined;
			}

			throw error;
		}
	};

	for (const pattern of expanded) {
		const matcherPattern = toMatcherPattern(pattern);
		const segments = matcherPattern.split('/');
		const firstGlob = segments.findIndex(segment => segment !== '' && hasPatternSyntax(segment));
		if (firstGlob === -1) {
			literals.push(unescapePath(matcherPattern));
			continue;
		}

		const suffix = segments.slice(firstGlob);
		if (suffix.includes('..')) {
			throw new Error('Place parent directory segments before glob syntax.');
		}

		// Read the literal base directly. Passing it to fast-glob can hide explicit symlink bases or change escaped names.
		const prefix = firstGlob === 0 ? '' : unescapePath(`${segments.slice(0, firstGlob).join('/')}/`);
		const requiresDirectory = suffix.at(-1) === '.' || suffix.at(-1) === '';
		const relativePattern = suffix.filter(segment => segment !== '.' && segment !== '').join('/') + (requiresDirectory ? '/' : '');
		// A suffix of only globstars can also match the named base, which fast-glob never returns when walking from it.
		if (prefix && /^\*\*(?:\/\*\*)*\/?$/u.test(relativePattern)) {
			literals.push(prefix);
		}

		// A leading bang outside an extglob names the bang itself.
		const match = isNegativeGlob(relativePattern) ? `\\${relativePattern}` : relativePattern;
		if (!groups.has(prefix)) {
			groups.set(prefix, []);
		}

		if (match.endsWith('/**')) {
			// A trailing globstar can consume zero segments. Match the base as a directory and require a child for the descendant matches.
			groups.get(prefix).push(match.slice(0, -2), `${match}/*`);
		} else {
			groups.get(prefix).push(match);
		}
	}

	const resultGroups = await Promise.all([
		...literals.map(async filePath => {
			const directoryOnly = filePath.endsWith('/');
			const stats = await readPath(directoryOnly ? stat : lstat, asFileSystemPath(cwd, filePath));
			return stats && (!directoryOnly || stats.isDirectory()) ? [filePath] : [];
		}),
		...Array.from(groups, async ([prefix, groupPatterns]) => {
			const directory = prefix ? asFileSystemPath(cwd, prefix) : cwd;
			// The filesystem must interpret `link/..` before fast-glob joins the search base.
			const searchDirectory = toPosixPath(directory).split('/').includes('..') ? await readPath(realpath, directory) : directory;
			if (searchDirectory === undefined) {
				return [];
			}

			// The fast-glob walker treats a backslash in its search root as a separator.
			if (path.sep === '/' && searchDirectory.includes('\\')) {
				throw new Error('Glob search bases cannot contain backslashes on this platform.');
			}

			const matches = await fastGlob(groupPatterns, {...search, cwd: searchDirectory});
			return matches.map(match => prefix + match);
		}),
	]);

	const uniqueMatches = new Map();
	for (const filePath of resultGroups.flat()) {
		const key = resultKey(filePath);
		if (!uniqueMatches.has(key)) {
			uniqueMatches.set(key, filePath);
		}
	}

	return uniqueMatches.values().toArray();
}
