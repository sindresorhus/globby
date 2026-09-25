import fs from 'node:fs';
import process from 'node:process';
import path from 'node:path';
import os from 'node:os';
import fastGlob from 'fast-glob';
import gitIgnore from 'ignore';
import isPathInside from 'is-path-inside';
import micromatch from 'micromatch';
import {
	isNegativePattern,
	isNegativeGlob,
	canReadRule,
	toIgnoreMatcherText,
	toIgnoreMatcherRule,
	checkCwdOption,
	checkCwdOptionAsync,
	getReadFileMethod,
	getReadFileSyncMethod,
	getAsyncStatMethod,
	getStatSyncMethod,
	findGitRoot,
	findGitRootSync,
	getParentGitignorePaths,
	buildPrunePatternsAndGuards,
	toSearchFileSystem,
	toAsyncSearchFileSystem,
	toSyncSearchFileSystem,
	filterDirectoryReads,
	EVERY_DIRECTORY_BELOW,
	negationsCouldRescue,
	normalizeCwdOption,
	toPatternsArray,
	toIgnorePatterns,
	toFileSystemPath,
	toPosixPath,
	resolveCwd,
	resolveCwdAsync,
} from './utilities.js';

// The directory git keeps its own files in is not read, since the paths inside it are not paths of the work tree. Neither is `node_modules`, which is the largest walk in most repositories and is almost always ignored itself, so an ignore file in it decides nothing that comes back. The search for files other than `.gitignore` cannot prune it with the rules, so it would walk every package. A repository that does not ignore its `node_modules` has the ignore files in it left unread, which is documented.
const defaultIgnoredDirectories = [
	'**/.git',
	'**/node_modules',
];
// The search asks for its paths relative and the callers resolve them against the cwd, because fast-glob rewrites a backslash in a path it is asked to make absolute, and on POSIX a backslash is an ordinary character in a name: the ignore file in a directory called `a\b` would be reported as one in a directory called `a/b`, which names nothing that can be read.
const ignoreFilesGlobOptions = {
	absolute: false,
	dot: true,
};

export const GITIGNORE_FILES_PATTERN = '**/.gitignore';

// How many `[include]` levels Git follows before it gives up. The config file itself is not an include, so a chain of ten is read and the eleventh is not.
const MAX_INCLUDE_DEPTH = 10;

// A missing file is skipped, and with `suppressErrors` any file that cannot be read is.
const shouldSkipIgnoreFileError = (error, suppressErrors) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR' || Boolean(suppressErrors);

const createReadError = (kind, filePath, error) => {
	const prefix = `Failed to read ${kind} at ${filePath}`;
	return error instanceof Error ? new Error(`${prefix}: ${error.message}`, {cause: error}) : new Error(`${prefix}: ${String(error)}`);
};

/*
The file readers run generators that yield read requests and receive the contents or the error. Repository metadata requests specify a regular-file check.
*/
const runSync = (generator, readFileSync, readRegularFileSync) => {
	let step = generator.next();
	while (!step.done) {
		let content;
		try {
			content = typeof step.value === 'string'
				? readFileSync(step.value, 'utf8')
				: readRegularFileSync(step.value.filePath);
		} catch (error) {
			step = generator.throw(error);
			continue;
		}

		step = generator.next(content);
	}

	return step.value;
};

const runAsync = async (generator, readFile, readRegularFile) => {
	let step = generator.next();
	while (!step.done) {
		let content;
		try {
			// eslint-disable-next-line no-await-in-loop
			content = await (typeof step.value === 'string' ? readFile(step.value, 'utf8') : readRegularFile(step.value.filePath));
		} catch (error) {
			step = generator.throw(error);
			continue;
		}

		step = generator.next(content);
	}

	return step.value;
};

function * readFileOrSkip(filePath, suppressErrors, kind = 'ignore file', {skipsAccessError = false, regularFile = false} = {}) {
	try {
		const content = yield regularFile ? {filePath} : filePath;
		return content === undefined ? undefined : {filePath, content};
	} catch (error) {
		if (shouldSkipIgnoreFileError(error, suppressErrors) || (skipsAccessError && error?.code === 'EACCES')) {
			return undefined;
		}

		throw createReadError(kind, filePath, error);
	}
}

// Open repository metadata without waiting on a pipe. Check the same descriptor used for the read so a path change cannot invalidate the check.
// Use the adapter's stat when provided for repository config, its includes, and commondir. The native read still checks the open descriptor before reading.
// eslint-disable-next-line no-bitwise
const repositoryMetadataFlags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);

const getReadRegularFileSyncMethod = (fsImplementation, readFileSync) => {
	if (fsImplementation?.readFileSync) {
		const stat = getStatSyncMethod(fsImplementation);
		return filePath => stat(filePath)?.isFile?.() ? readFileSync(filePath, 'utf8') : undefined;
	}

	const customStat = fsImplementation?.statSync && getStatSyncMethod(fsImplementation);
	return filePath => {
		if (customStat && !customStat(filePath)?.isFile?.()) {
			return undefined;
		}

		const descriptor = fs.openSync(filePath, repositoryMetadataFlags);
		try {
			return fs.fstatSync(descriptor).isFile() ? fs.readFileSync(descriptor, 'utf8') : undefined;
		} finally {
			fs.closeSync(descriptor);
		}
	};
};

const getReadRegularFileMethod = (fsImplementation, readFile) => {
	if (typeof fsImplementation?.promises?.readFile === 'function' || fsImplementation?.readFile || fsImplementation?.readFileSync) {
		// Custom adapters expose path operations, so check their metadata before asking them to read.
		const stat = getAsyncStatMethod(fsImplementation);
		return async filePath => {
			const metadata = await stat(filePath);
			return metadata?.isFile?.() ? readFile(filePath, 'utf8') : undefined;
		};
	}

	// The async search adapter exposes all supported custom stat methods through stat.
	const customStat = fsImplementation?.stat && getAsyncStatMethod(fsImplementation);
	return async filePath => {
		if (customStat) {
			const metadata = await customStat(filePath);
			if (!metadata?.isFile?.()) {
				return undefined;
			}
		}

		const file = await fs.promises.open(filePath, repositoryMetadataFlags);
		try {
			const metadata = await file.stat();
			return metadata.isFile() ? await file.readFile('utf8') : undefined;
		} finally {
			await file.close();
		}
	};
};

// Normalize the lines once, so matching and pruning use the same rules without parsing the file again.
function * readIgnoreFile(filePath, suppressErrors) {
	const file = yield * readFileOrSkip(filePath, suppressErrors);
	return file && {
		filePath,
		directory: path.dirname(filePath),
		lines: readIgnoreFileLines(file.content),
		isGitignore: path.basename(filePath) === '.gitignore',
	};
}

const readIgnoreFilesSafely = async (paths, readFileMethod, suppressErrors) => {
	// Every read settles before a failure is reported, so the one named is the first in order, as in the sync version, and not whichever lost the race.
	const outcomes = await Promise.allSettled(paths.map(filePath => runAsync(readIgnoreFile(filePath, suppressErrors), readFileMethod)));
	const files = [];
	for (const outcome of outcomes) {
		if (outcome.status === 'rejected') {
			throw outcome.reason;
		}

		if (outcome.value) {
			files.push(outcome.value);
		}
	}

	return files;
};

const readIgnoreFilesSafelySync = (paths, readFileSyncMethod, suppressErrors) => paths
	.map(filePath => runSync(readIgnoreFile(filePath, suppressErrors), readFileSyncMethod))
	.filter(Boolean);

const hasGitignoreBasename = pattern => path.posix.basename(pattern) === '.gitignore';

// Expand alternatives before deciding which searches use Git's link policy. Fast-glob applies the same exclusions to every positive pattern.
const expandIgnoreFilePatterns = patterns => patterns.some(pattern => pattern.includes('{'))
	? [...new Set(fastGlob.generateTasks(patterns).flatMap(task => task.patterns))]
	: patterns;

const getIgnoreFileSearches = (patterns, normalizedOptions) => {
	const options = {...normalizedOptions, ...ignoreFilesGlobOptions}; // Override the dot and absolute flags for discovery.
	// The Git walk still starts at cwd so fast-glob applies its normal exclusions and never enters a directory link. Known ancestor files use their separate searches.
	if (options.mayReadDirectory && patterns.includes(GITIGNORE_FILES_PATTERN)) {
		options.fs = filterDirectoryReads(options.fs, options.mayReadDirectory);
	}

	if (!options.followSymbolicLinks) {
		return [{patterns, options}];
	}

	const negative = patterns.filter(pattern => isNegativeGlob(pattern));
	const positive = patterns.filter(pattern => !isNegativeGlob(pattern));
	// Git opens an ignore file without following a symbolic link, and does not walk into a directory that is one either. Custom ignore files use the caller's link policy.
	const gitignore = positive.filter(pattern => hasGitignoreBasename(pattern));
	const custom = positive.filter(pattern => !hasGitignoreBasename(pattern));

	return [
		{patterns: [...gitignore, ...negative], options: {...options, followSymbolicLinks: false}},
		{patterns: [...custom, ...negative], options},
	].filter(search => search.patterns.length > negative.length);
};

const globIgnoreFiles = async (patterns, normalizedOptions) => {
	const searches = getIgnoreFileSearches(patterns, normalizedOptions);
	const matches = await Promise.all(searches.map(search => fastGlob(search.patterns, search.options)));
	return matches.flat();
};

const globIgnoreFilesSync = (patterns, normalizedOptions) => getIgnoreFileSearches(patterns, normalizedOptions)
	.flatMap(search => fastGlob.sync(search.patterns, search.options));

// Normalize a raw ignore-file line the way git does: strip trailing spaces. "Trailing spaces are ignored unless they are quoted with backslash" - a backslash-escaped trailing space is kept, still escaped, so the line can be re-fed to the `ignore` package without being stripped again. Git strips spaces and nothing else, so a rule ending in a tab keeps naming a file that ends in a tab.
const normalizeIgnoreFileLine = line => {
	let whitespaceStart = line.length;
	while (whitespaceStart > 0 && line[whitespaceStart - 1] === ' ') {
		whitespaceStart--;
	}

	if (whitespaceStart === line.length) {
		return line;
	}

	let backslashCount = 0;
	for (let index = whitespaceStart - 1; index >= 0 && line[index] === '\\'; index--) {
		backslashCount++;
	}

	return backslashCount % 2 === 1
		? line.slice(0, whitespaceStart) + ' '
		: line.slice(0, whitespaceStart);
};

// A line that is nothing but a negation sign names no pattern, so git has no rule for it. The matcher would read it as re-including everything, so it is dropped like an empty line.
const isEmptyPattern = line => line === '!';

// A rule that ends in an odd number of backslashes escapes nothing, and git matches no path with it. The matcher skips one that ends in a single backslash and throws while compiling one that ends in more, so all of them are dropped here.
const endsInOddBackslashes = line => {
	const match = /(?<!\\)(?<backslashes>\\+)$/u.exec(line);
	return match !== null && match.groups.backslashes.length % 2 === 1;
};

// A rule's text without the negation sign that may open it, which is not part of what it names.
const ruleBody = line => isNegativePattern(line) ? line.slice(1) : line;

// A rule that is nothing but a separator, with or without `.` after it, names the very directory that holds the ignore file, which git never lets a rule exclude. Rebasing it leaves an empty body, which the matcher would read as everything below that directory, and a second separator is no name of a directory either, so `//` says as little as `/` does. A separator a backslash escapes is a different question, and an escape beside a separator is a third again, which `isUnreadableRule` asks.
const ONLY_SEPARATORS = /^\/+$/u;
const isIgnoreFileDirectoryRule = line => /^\/(?:\.\/?)*$/u.test(ruleBody(line)) || ONLY_SEPARATORS.test(ruleBody(line));

// Find the end of a bracket expression without interpreting its members. The matcher reads ranges and POSIX classes. We only need to skip their contents when examining separators and stars outside the set.
const getBracketExpressionEnd = (text, start) => {
	let index = start + 1;
	if (text[index] === '!' || text[index] === '^') {
		index++;
	}

	// A closing bracket as the first member is literal. A range consumes its endpoint, even when that endpoint could start a POSIX class.
	let hasPreviousMember = false;
	while (index < text.length) {
		const character = text[index];
		if (character === '\\') {
			index++;
			hasPreviousMember = true;
		} else if (character === '-' && hasPreviousMember && text[index + 1] !== ']') {
			index += text[index + 1] === '\\' ? 2 : 1;
			hasPreviousMember = false;
		} else if (text.startsWith('[:', index)) {
			const closingBracket = text.indexOf(']', index + 2);
			if (closingBracket === -1) {
				return undefined;
			}

			hasPreviousMember = closingBracket <= index + 2 || text[closingBracket - 1] !== ':';
			if (!hasPreviousMember) {
				index = closingBracket;
			}
		} else {
			hasPreviousMember = true;
		}

		index++;
		if (text[index] === ']') {
			return index + 1;
		}
	}
};

// Everything a rule is asked about its own text before the matcher ever sees it. Each is a case where Git matches no path and the rule would otherwise name one, which is the loudest kind of wrong answer there is: a file the rules exclude comes back in the results, or a rule that names nothing takes a directory with it. A bracket expression is stepped over whole, since a separator, a `.` or an escape inside one is a member of a set.
//
// - A pair of separators is an empty path segment, and no path has one: `a//b` names a path that cannot exist, and rebasing it would collapse the double slash and prune a real path instead.
// - A `.` or `..` segment names a path that only exists once those segments are resolved, which Git never matches: the pattern is literal, so `sub/./a` and `sub/../a` name no path at all, and Git normalizes neither, so rebasing one resolves the segment and excludes a real path instead.
// - A backslash before a separator escapes it into a character of the name the rule spells out, and no name holds one. Between two names the escape says nothing, since Git reads `a\/b` as the path `a/b`, but beside a separator it asks for two of them in a row, which is a path no name spells: `a\/` and `\/a` at the ends of a rule, `a\//b` and `**\//**` beside a separator, and `a\/\/b` between two escapes. The one rule an escape still names is one that ends with the escape and the separator that says the rule names a directory, `a\//`: the pattern left is the directory `a`, and a directory is asked about as a path with the separator added.
// - An unclosed bracket expression has no boundary to scan past. The matcher decides what a complete expression matches, including sets that name no paths.
// Whether the rule is one that names nothing, which is every case below.
const isUnreadableRule = line => {
	const text = ruleBody(line);
	// Whether the rule ends in the separator that says it names a directory. A separator the escape is part of is not that one, which is what tells `a\//` from `a\/`, and it is the last character of the rule that the escape below is allowed to be beside.
	const isDirectoryRule = text.endsWith('/') && !text.endsWith(String.raw`\/`);

	for (let index = 0; index < text.length; index++) {
		/* eslint-disable unicorn/no-break-in-nested-loop -- Every case advances the same rule cursor. */
		switch (text[index]) {
			case '\\': {
				// A run of an even number of backslashes is an escaped backslash, and the character beside it is the one that is escaped, so a run of them is stepped over whole.
				let end = index;
				while (text[end] === '\\') {
					end++;
				}

				const isAnEscape = (end - index) % 2 === 1;
				if (isAnEscape && text[end] === '/') {
					const before = text[index - 1];
					// The escape stands for the one separator between two names, or for the separator a directory is asked about with, and for nothing else.
					const after = text[end + 1];
					const betweenTwoNames = before !== undefined
						&& before !== '/'
						&& (after === undefined ? isDirectoryRule : after !== '/');
					if (!betweenTwoNames) {
						return true;
					}
				}

				index = isAnEscape ? end : end - 1;
				break;
			}

			case '[': {
				const end = getBracketExpressionEnd(text, index);
				if (end === undefined) {
					return true;
				}

				index = end - 1;
				break;
			}

			case '/': {
				// Nothing between two separators is a segment no path holds.
				if (text[index + 1] === '/') {
					return true;
				}

				break;
			}

			case '.': {
				// A `.` or `..` with nothing before it but the start of the rule or a separator, and nothing after it but a separator or the end of the rule, is a whole segment of the path, and Git matches none.
				if (index === 0 || text[index - 1] === '/') {
					const after = index + (text[index + 1] === '.' ? 2 : 1);
					if (after === text.length || text[after] === '/') {
						return true;
					}
				}

				break;
			}

			default: {
				break;
			}
		}
		/* eslint-enable unicorn/no-break-in-nested-loop */
	}

	return false;
};

// Normalize star runs for both the matcher and the fast-glob patterns used for pruning. A whole segment of two or more stars is a globstar. A run beside a name is a single wildcard.
//
// A separator a backslash escapes is a separator, and the character beside a run of stars is looked at through that escape: `**\/a` is the globstar `**` and the name `a`, while the character right after the run is a backslash and the run came out as the one wildcard it is not, so the rule reached the matcher as `*/a` and took everything below the first directory out of the results.
// Git decides what the run is from the two characters right after it: a separator escaped by the backslash beside the run still ends the segment, so `**\/a` is the globstar and the name `a`, while a backslash beside the run whose next character is another backslash is no escaped separator, and the run is the one wildcard it is, beside a name that ends in a backslash, however many backslashes follow it. A run of three of them before a separator is an escaped backslash and then an escaped separator, which is that same shape.
// Where the separator after a globstar is escaped it is not the globstar that stands for no directory at all: git reads the run as matching everything, separators included, and the escaped separator as an ordinary one beside it, so `**\/a` needs a directory before the `a` and `**\/*` needs a separator in the path at all. The matcher reads `**/` as any number of directories including none, which is the other globstar, so the run is written as the directory the escaped separator made obligatory.
const readStarRunsAsGlobstars = pattern => {
	// A `!` in front of a rule negates it and is no part of any segment, so a run of stars beside it is still a whole segment: `!**/a*` read `**` as the wildcards of a name and named nothing.
	const isNegated = pattern.startsWith('!');
	const rule = isNegated ? pattern.slice(1) : pattern;
	let normalized = isNegated ? '!' : '';

	for (let index = 0; index < rule.length; index++) {
		// An escaped star is a literal name character, so copy the escape whole before looking for a run beside it.
		if (rule[index] === '\\') {
			normalized += rule[index + 1] === '/' ? '/' : rule.slice(index, index + 2);
			index++;
			continue;
		}

		// A star inside a bracket expression is a member of the set and no part of a run, so `[a-**]` keeps its `*`. Copy each expression whole, as one name character beside a run.
		if (rule[index] === '[') {
			const end = getBracketExpressionEnd(rule, index);
			normalized += rule.slice(index, end);
			index = end - 1;
			continue;
		}

		if (rule[index] !== '*') {
			normalized += rule[index];
			continue;
		}

		let end = index + 1;
		while (rule[end] === '*') {
			end++;
		}

		const escapedSeparator = rule.startsWith(String.raw`\/`, end);
		const isGlobstar = end - index > 1
			&& (index === 0 || rule[index - 1] === '/')
			&& (end === rule.length || rule[end] === '/' || escapedSeparator);
		if (isGlobstar) {
			normalized += escapedSeparator ? '*/**' : '**';
		} else {
			normalized += '*';
		}

		index = end - 1;
	}

	return normalized;
};

// Git reads a line as a C string, so a null byte ends it and whatever is behind that byte is no part of the rule: `a\0b` is the rule `a`, and a rule that begins with one names nothing. The byte was kept in the rule, so the regular expression built from it named nothing at all, and `a` came back in the results where git has it ignored.
const withoutWhatIsBehindANullByte = line => {
	const end = line.indexOf('\0');
	return end === -1 ? line : line.slice(0, end);
};

const readIgnoreFileLines = content => content
	.split('\n')
	.map(line => withoutWhatIsBehindANullByte(line))
	// Git drops one line-ending carriage return from every line, whether or not a line feed follows it, so a file whose last line feed was lost still reads. It has to go before the trailing spaces are read, which is the order Git reads them in.
	.map(line => (line.endsWith('\r') ? line.slice(0, -1) : line))
	// A byte order mark opens the file, so only the first line loses it. On a later line the mark is part of the pattern, which then names a file that starts with it.
	.map((line, index) => normalizeIgnoreFileLine(index === 0 ? line.replace(/^\u{FEFF}/u, '') : line))
	.filter(line => line
		&& !line.startsWith('#')
		&& !isEmptyPattern(line)
		&& !endsInOddBackslashes(line)
		&& !isIgnoreFileDirectoryRule(line)
		&& !isUnreadableRule(line))
	.map(line => readStarRunsAsGlobstars(line));

/**
Get the lines of every ignore file, as git reads them, each paired with the directory of the file that declared them.

Anchoring is only meaningful relative to that directory, and the rebased patterns have already lost it, so keep the originals for anything that has to reason about which paths a rule covers.

The rules of a file outside the base directory name nothing to the matcher, which reads them against that base, so they are left out here too, or the search would skip what the filter keeps. See `getBaseDirectory` for which directory that is.
@param {Array<{directory: string, lines: string[]}>} files - Parsed ignore files, in precedence order.
@param {string} baseDir - The directory the matcher uses as its root.
*/
const getIgnoreRules = (files, baseDir) => files.flatMap(file => {
	const {directory} = file;
	return directory !== baseDir && !isPathInside(directory, baseDir) ? [] : file.lines.map(pattern => ({pattern, directory}));
});

// The directory the rules are read against: the repository root or the cwd, or the directory above it that also holds an ignore file the caller named outside it, such as `../.prettierignore`. Each rule is rebased from its own file onto this directory, so a rule above the cwd still names what it names from where it is.
const getBaseDirectory = (files, cwd, gitRoot) => {
	let baseDir = gitRoot || cwd;
	for (const {directory} of files) {
		while (!isInsideOrEqual(directory, baseDir) && path.dirname(baseDir) !== baseDir) {
			baseDir = path.dirname(baseDir);
		}
	}

	return baseDir;
};

const buildIgnoreResult = (files, normalizedOptions, gitRoot, globalIgnoreFile) => {
	if (globalIgnoreFile) {
		// The global file is interpreted as if it were at the repository root, regardless of where it is stored. Keeping its logical directory with its lines lets every source use the same matching and pruning pipeline.
		files = [{
			directory: gitRoot ?? normalizedOptions.cwd,
			lines: readIgnoreFileLines(globalIgnoreFile.content),
			isGitignore: true,
		}, ...files];
	}

	const baseDir = getBaseDirectory(files, normalizedOptions.cwd, gitRoot);
	const patternGroups = getIgnorePatternGroups(files, baseDir, normalizedOptions.ignoreCase);
	// Global rules come first, so a local negation re-includes a file or directory unless a parent remains ignored. One matcher weighs both sets of rules together, including directory negations and the files below them.
	const matcher = createIgnoreMatcher(patternGroups, normalizedOptions.cwd, baseDir, normalizedOptions);

	return {
		patterns: patternGroups.flatMap(group => group.patterns),
		rules: getIgnoreRules(files, baseDir),
		matcher,
		predicate: fileOrDirectory => matcher(fileOrDirectory).ignored,
		usingGitRoot: Boolean(gitRoot && gitRoot !== normalizedOptions.cwd),
	};
};

// A leading or inner slash anchors the rule to its ignore file. Prefix unanchored rules with a globstar and keep a bare directory globstar below its base.
// Join the rule as text so slashes and dots inside bracket expressions keep their literal meaning.
const applyBaseToPattern = (pattern, base) => {
	const isNegative = isNegativePattern(pattern);
	const sign = isNegative ? '!' : '';
	const cleanPattern = ruleBody(pattern);

	if (!base) {
		return sign + cleanPattern.replace(/^\/\*\*(?=\/|$)/u, '**');
	}

	const body = cleanPattern.startsWith('/') ? cleanPattern.slice(1) : cleanPattern;
	const slashIndex = cleanPattern.indexOf('/');
	const hasNonTrailingSlash = slashIndex !== -1 && slashIndex !== cleanPattern.length - 1;
	const prefix = hasNonTrailingSlash || EVERY_DIRECTORY_BELOW.test(body) ? '' : '**/';
	return `${sign}${base}/${prefix}${body}`;
};

// Escape syntax in the literal directory part before adding the pattern.
const MATCHER_SYNTAX_CHARACTER = /[!#*?[\\\]]/gu;

const parseIgnoreFile = (directory, lines, cwd) => {
	const base = toPosixPath(path.relative(cwd, directory)).replaceAll(MATCHER_SYNTAX_CHARACTER, character => '\\' + character);
	return lines.map(pattern => toIgnoreMatcherRule(applyBaseToPattern(pattern, base)));
};

// A path reached through a symbolic link is not textually inside the base directory, but it names a file in it, and git answers for the real path. Only a path that falls outside needs resolving, so this costs nothing for the paths that are already inside.
const resolveInside = (filePath, base, fsImplementation) => {
	const resolved = resolveCwd(filePath, fsImplementation);
	return isPathInside(resolved, base) ? path.relative(base, resolved) : undefined;
};

// The caller has already resolved every non-empty relative path.
const toRelativePath = (fileOrDirectory, cwd, fsImplementation) => {
	if (!fileOrDirectory) {
		return fileOrDirectory;
	}

	// An empty relative path names the base itself. On Windows, a different root can return the resolved destination instead of a relative path.
	const relativePath = path.relative(cwd, fileOrDirectory);
	if (
		relativePath === '..'
		|| relativePath.startsWith(`..${path.sep}`)
		|| (path.isAbsolute(relativePath) && relativePath === path.resolve(fileOrDirectory))
	) {
		// Path is outside cwd, so it cannot be ignored by patterns in cwd. Return undefined to indicate this path is outside scope
		return resolveInside(fileOrDirectory, cwd, fsImplementation);
	}

	return relativePath;
};

const notIgnored = {ignored: false, unignored: false};

const isInsideOrEqual = (filePath, directory) => path.relative(directory, filePath) === '' || isPathInside(filePath, directory);

/**
Build a matcher that evaluates filesystem paths against the collected rules.

@param {Array<{patterns: string[], ignoreCase: boolean}>} groups - The rule groups in source order.
@param {string} cwd - The resolved cwd, which relative paths are resolved against.
@param {string} baseDir - The directory the patterns are anchored at, spelled the way `cwd` is.
@param {object} [options] - Settings for paths that need resolution.
@param {object} [options.fs] - Optional fs implementation, asked for the real path of a path that falls outside the base.
@param {string} [options.requestedCwd] - The cwd as the caller spelled it, which may name the same directory through a symbolic link.
*/
const createIgnoreMatcher = (groups, cwd, baseDir, {fs: fsImplementation, requestedCwd = cwd} = {}) => {
	// Adding a matcher preserves the case setting of its rules. A single matcher can then apply negations and the parent directory check across all sources.
	const matchers = groups.map(({patterns, ignoreCase}) => gitIgnore({ignoreCase}).add(patterns.filter(pattern => canReadRule(pattern))));
	const ignores = matchers.length === 1 ? matchers[0] : gitIgnore().add(matchers);
	// Normalize to handle path separator and . / .. components consistently
	const resolvedCwd = path.resolve(cwd);
	const resolvedBaseDir = path.resolve(baseDir);

	// The other spellings a path can come in, each with the resolved directory it names. The cwd as the caller named it is one when its spelling differs. The base in that spelling is the same step back from it, but only when that really names the base: it does not when the cwd is a link into a directory below the base.
	const requestedBaseDir = path.resolve(requestedCwd, path.relative(resolvedCwd, resolvedBaseDir));
	const respellings = requestedCwd === resolvedCwd ? [] : [[requestedCwd, resolvedCwd]];
	if (requestedBaseDir !== resolvedBaseDir && resolveCwd(requestedBaseDir, fsImplementation) === resolvedBaseDir) {
		respellings.push([requestedBaseDir, resolvedBaseDir]);
	}

	return fileOrDirectory => {
		fileOrDirectory = toFileSystemPath(fileOrDirectory);
		if (typeof fileOrDirectory !== 'string') {
			throw new TypeError('The path to filter must be a path or a `file:` URL');
		}

		// Only the platform separator ends a path: on POSIX a backslash is an ordinary character in a name, and treating it as a separator would read a file called `weird\` as a directory, which every rule that matches directories would then claim.
		const hasTrailingSeparator = fileOrDirectory.endsWith('/')
			|| (path.sep === '\\' && fileOrDirectory.endsWith('\\'));

		// A relative path is relative to the cwd, while the patterns are anchored at the base directory, which is the git root when the ignore files above the cwd are read too. A trailing separator is what tells a directory rule that this is a directory, and resolving drops it, so it goes back on.
		// Normalize relative paths:
		// - Git treats './foo' as 'foo' when checking against patterns
		// - Patterns starting with './' in .gitignore are invalid and don't match anything
		// - The ignore library expects normalized paths without './' prefix
		// Paths with ../ can point outside cwd. The resolved path is checked against the base directory below and returns undefined when outside its scope.
		if (fileOrDirectory && !path.isAbsolute(fileOrDirectory)) {
			fileOrDirectory = path.resolve(cwd, fileOrDirectory) + (hasTrailingSeparator ? path.sep : '');
		} else {
			// The cwd was named the other way on the way in, which is the same directory, so a path in that spelling is the same path in the resolved one. It is respelled rather than resolved: that would read through a symbolic link inside the tree as well, and a rule would then decide what the link matches by the name of the directory it points at.
			const respelling = respellings.find(([requested]) => isInsideOrEqual(fileOrDirectory, requested));
			if (respelling) {
				const [requested, resolved] = respelling;
				fileOrDirectory = path.resolve(resolved, path.relative(requested, fileOrDirectory)) + (hasTrailingSeparator ? path.sep : '');
			}
		}

		// Check paths relative to the rule base, including the cwd when an ignore file above it applies.
		let relativePath = toRelativePath(fileOrDirectory, resolvedBaseDir, fsImplementation);

		// An undefined path is outside the base, and an empty path names the base itself. Neither can be ignored by these patterns.
		if (!relativePath) {
			return notIgnored;
		}

		if (hasTrailingSeparator && !relativePath.endsWith(path.sep)) {
			relativePath += path.sep;
		}

		return ignores.test(toIgnoreMatcherText(toPosixPath(relativePath)));
	};
};

const normalizeOptions = (options = {}, {suppressDiscoveryErrors = options.suppressErrors ?? false, getDiscoveryScope} = {}, resolvedCwd) => {
	// The `ignore` option here is not the one the glob functions take: it keeps paths out of the search for the ignore files rather than out of the results. It is a list of patterns either way, so a value that is not one is named here rather than left for the search to report.
	const ignoreOption = toIgnorePatterns(options.ignore);

	// Git reads the ignore files of the directory it really is in, so a cwd reached through a symbolic link is resolved before the search walks up from it. The spelling the caller used is kept as well, since a path they build from it names the same files and the matcher has to read both against the directory they share; see `toRelativePath`.
	const requestedCwd = normalizeCwdOption(options.cwd) ?? process.cwd();
	const cwd = resolvedCwd ?? resolveCwd(requestedCwd, options.fs);

	// Adjust deep option for fast-glob: fast-glob's deep counts differently than expected. User's deep: 0 = root only -> fast-glob needs: 1. User's deep: 1 = root + 1 level -> fast-glob needs: 2
	const scope = getDiscoveryScope?.(cwd);
	const depth = scope?.depth ?? options.deep;
	const deep = typeof depth === 'number' ? Math.max(0, depth) + 1 : Infinity;

	// Only pass through specific fast-glob options that make sense for finding ignore files
	return {
		cwd,
		requestedCwd,
		// Discovery for a glob can reach directories that its actual patterns never search. A predicate has no second search and uses the caller's error policy for discovery as well.
		suppressErrors: suppressDiscoveryErrors,
		// Whether an ignore file that cannot be read is reported at all.
		reportUnreadableIgnoreFiles: options.suppressErrors ?? false,
		deep,
		includesDirectory: scope?.includesDirectory,
		mayReadDirectory: scope?.mayReadDirectory,
		ignore: [...ignoreOption, ...defaultIgnoredDirectories],
		followSymbolicLinks: options.followSymbolicLinks ?? true,
		concurrency: options.concurrency,
		throwErrorOnBrokenSymbolicLink: options.throwErrorOnBrokenSymbolicLink ?? false,
		fs: toSearchFileSystem(options.fs),
	};
};

// A search from the real cwd must also recognize absolute pattern paths written through the caller's cwd.
const patternsFromResolvedCwd = (patterns, {cwd, requestedCwd}) => {
	const directoryPrefix = directory => fastGlob.convertPathToPattern(path.resolve(directory)).replace(/\/?$/u, '/');
	const requestedPrefix = directoryPrefix(requestedCwd);
	const resolvedPrefix = directoryPrefix(cwd);
	if (requestedPrefix === resolvedPrefix) {
		return patterns;
	}

	return patterns.map(pattern => {
		const sign = isNegativeGlob(pattern) ? '!' : '';
		const body = pattern.slice(sign.length);
		if (!body.startsWith(requestedPrefix)) {
			return pattern;
		}

		const suffix = body.slice(requestedPrefix.length);
		return suffix.split('/').includes('..') ? pattern : sign + resolvedPrefix + suffix;
	});
};

const GIT_CONFIG_ESCAPES = {b: '\b', n: '\n', t: '\t'};

// Reads a value the way git's `parse_value` does: quoted and unquoted parts joined, whitespace outside quotes trimmed at the ends, a comment from an unquoted `#` or `;`, and backslash escapes decoded everywhere. A line continuation (a `\` at the end of the line) is not supported.
const parseGitConfigValue = value => {
	let result = '';
	let pendingWhitespace = '';
	let isQuoted = false;

	for (let index = 0; index < value.length; index++) {
		const character = value[index];

		if (!isQuoted && (character === ' ' || character === '\t')) {
			if (result !== '') {
				pendingWhitespace += character;
			}

			continue;
		}

		if (!isQuoted && (character === '#' || character === ';')) {
			break;
		}

		result += pendingWhitespace;
		pendingWhitespace = '';

		if (character === '"') {
			isQuoted = !isQuoted;
			continue;
		}

		if (character === '\\' && index + 1 < value.length) {
			index++;
			result += GIT_CONFIG_ESCAPES[value[index]] ?? value[index];
			continue;
		}

		result += character;
	}

	return result;
};

// Git takes a relative `include.path` from the directory of the config file that has it, but a relative `core.excludesfile` from the top of the working tree, so the caller gives the base. Like git, a `~/` path may lead out of the home directory. A `:(optional)` prefix says that a missing file is no error, which every file read here already is. A `~user/` path names the home directory of another user, which Node.js has no way to look up, so it is not supported.
const resolveConfigPath = (configPath, baseDirectory) => {
	configPath = configPath.replace(/^:\(optional\)/u, '');

	if (configPath.startsWith('~/')) {
		return path.join(os.homedir(), configPath.slice(2));
	}

	return path.isAbsolute(configPath) ? configPath : path.resolve(baseDirectory, configPath);
};

const parseGitConfigSection = line => {
	let isInQuotes = false;

	for (let index = 1; index < line.length; index++) {
		const character = line[index];

		if (character === '\\') {
			index++;
			continue;
		}

		if (character === '"') {
			isInQuotes = !isInQuotes;
			continue;
		}

		if (character === ']' && !isInQuotes) {
			// Whatever follows the closing bracket is not part of the section name, and Git reads the section anyway, reading a key there as one of the section. Dropping the section over that left every key after it, `core.excludesfile` included, unread.
			return {section: line.slice(1, index).trim(), remainder: line.slice(index + 1).trim()};
		}
	}

	return undefined;
};

const parseGitConfigEntry = line => {
	const match = line.match(/^(?<key>[\d\-.A-Za-z]+)(?:\s*=\s*(?<value>(?:\S.*)?)|\s*(?:[#;].*)?)$/u);

	if (!match) {
		return undefined;
	}

	const {key, value} = match.groups;
	return {key: key.toLowerCase(), value: value === undefined ? undefined : parseGitConfigValue(value)};
};

const parseIncludeIfCondition = section => section?.match(/^includeif\s+"(?<condition>[^"]+)"$/iu)?.groups.condition;

const normalizeGitConfigConditionPattern = (pattern, configFilePath, fsImplementation) => {
	pattern = toPosixPath(pattern);

	// Git expands the home directory, or the directory of the config file, and wildmatches what is left with the `.` and `..` in it still in it. Resolving them made a condition match a git directory Git does not match, and globby read an include Git does not.
	if (pattern.startsWith('~/')) {
		pattern = `${toPosixPath(os.homedir())}/${pattern.slice(2)}`;
	} else if (pattern.startsWith('./')) {
		// Git resolves the config file itself, so a config reached through a symbolic link, to the file or to a directory above it, names the directory the real file is in.
		// That directory is matched literally, while the condition after it keeps its pattern syntax.
		const directory = toPosixPath(path.dirname(resolveCwd(configFilePath, fsImplementation))).replaceAll(/[*?[\\]/gu, String.raw`\$&`);
		pattern = `${directory}/${pattern.slice(2)}`;
	} else if (!path.isAbsolute(pattern)) {
		pattern = `**/${pattern}`;
	}

	if (pattern.endsWith('/')) {
		pattern += '**';
	}

	return pattern;
};

const gitConfigGlobToRegex = (pattern, flags) => {
	let regex = '';

	for (let index = 0; index < pattern.length; index++) {
		let character = pattern[index];

		// A run of two or more stars is the globstar only as a whole segment. Anywhere else it is one wildcard of a name, which is how Git reads it.
		if (character === '*') {
			let runEnd = index + 1;
			while (pattern[runEnd] === '*') {
				runEnd++;
			}

			const isGlobstar = runEnd - index > 1 && (index === 0 || pattern[index - 1] === '/');
			if (isGlobstar && pattern[runEnd] === '/') {
				regex += '(?:.*/)?';
				index = runEnd;
			} else if (isGlobstar && (runEnd === pattern.length || pattern.startsWith(String.raw`\/`, runEnd))) {
				// An escaped separator stays mandatory, so the globstar spans directories but leaves the separator to the escape handling below.
				regex += '.*';
				index = runEnd - 1;
			} else {
				regex += '[^/]*';
				index = runEnd - 1;
			}

			continue;
		}

		if (character === '?') {
			regex += '[^/]';
			continue;
		}

		if (character === '[') {
			const closingBracketIndex = pattern.indexOf(']', index + 1);
			if (closingBracketIndex !== -1) {
				const bracketContent = pattern.slice(index + 1, closingBracketIndex);
				if (bracketContent) {
					const negatedBracketContent = bracketContent[0] === '!' ? `^${bracketContent.slice(1)}` : bracketContent;
					regex += `[${negatedBracketContent}]`;
					index = closingBracketIndex;
					continue;
				}
			}
		}

		// Git reads `\x` as the literal character x, so an escaped separator is an ordinary one and an escaped star is the character it lost. A backslash left at the end of the pattern escapes nothing and is read as itself. A bare star never reaches the escape below, so the star in the set is only the escaped one.
		if (character === '\\' && index + 1 < pattern.length) {
			character = pattern[index + 1];
			index++;
		}

		regex += /[$()*+.?[\\\]^{|}]/u.test(character) ? `\\${character}` : character;
	}

	try {
		return new RegExp(`^${regex}$`, flags);
	} catch {
		// If regex construction fails (e.g., invalid bracket expression), there is no match.
		return undefined;
	}
};

// A subsection name is a quoted string, and git reads `\X` in it as a plain `X` (`\r` and `\t` included). This happens before the pattern is read, so `\*` is a wildcard.
const unescapeConditionPattern = pattern => pattern.replaceAll(/\\(?<character>.)/gsu, '$<character>');

// Whether a `gitdir:` condition names the git directory, which `gitDirectories` holds in each spelling Git tries.
const matchesIncludeIfCondition = (condition, gitDirectories, configFilePath, fsImplementation) => {
	if (gitDirectories.length === 0) {
		return false;
	}

	// Git reads the predicate as it stands: the keyword is matched with its case, `gitdir/i:` being the one that ignores it, and the space after the colon is part of the pattern. Case folding the keyword and trimming the pattern made conditions match that Git does not match, so globby read includes it does not.
	const match = condition.match(/^(?<keyword>gitdir|gitdir\/i):(?<rawPattern>.*)$/u);
	if (!match) {
		return false;
	}

	const {keyword, rawPattern} = match.groups;
	const pattern = normalizeGitConfigConditionPattern(unescapeConditionPattern(rawPattern), configFilePath, fsImplementation);
	const isCaseInsensitive = keyword === 'gitdir/i';
	const regularExpression = gitConfigGlobToRegex(pattern, isCaseInsensitive ? 'i' : undefined);
	return regularExpression !== undefined && gitDirectories.some(gitDirectory => regularExpression.test(toPosixPath(path.resolve(gitDirectory))));
};

const shouldIncludeConfigSection = (section, gitDirectories, configFilePath, fsImplementation) => {
	if (section?.toLowerCase() === 'include') {
		return true;
	}

	// `globalGitignore` intentionally keeps `includeIf` support narrow. Only `gitdir:` and `gitdir/i:` conditions are treated as active here. Other Git predicates such as `onbranch:` are outside this feature's supported boundary and are documented as unsupported.
	const condition = parseIncludeIfCondition(section);
	return condition ? matchesIncludeIfCondition(condition, gitDirectories, configFilePath, fsImplementation) : false;
};

/**
The entries a Git config declares, in the order Git reads them.

Git expands an include where it stands, so a value written after one is read after whatever that one declared, and wins. The order is therefore the whole point of this list, and the caller walks it in sequence rather than reading one file and then its includes.

The caller is responsible for reading the included files and recursing (sync or async).
@param {string} content - The full text of a Git config file.
@yields {{key: string, value: string | undefined, section: string | undefined}} The entry and its section.
*/
function * readGitConfigEntries(content) {
	let section;
	for (let line of content.split(/\r?\n/u)) {
		line = line.trim();
		if (!line || line.startsWith('#') || line.startsWith(';')) {
			continue;
		}

		if (line.startsWith('[')) {
			const header = parseGitConfigSection(line);
			section = header?.section;
			// A key on the section header line belongs to that section, and a comment there is not a key at all, which the entry parse settles on its own.
			line = header?.remainder ?? '';
		}

		const entry = parseGitConfigEntry(line);
		if (entry) {
			yield {...entry, section};
		}
	}
}

// The core setting a config file and its includes leave in force. Git fails on an include cycle. Here a file already on the include chain is skipped, so a file that includes itself many times is not read an exponential number of times.
function * readCoreConfigValue(file, options, includeChain = []) {
	const {gitDirectories, readValue, readIncludedFile, fs: fsImplementation} = options;
	includeChain = [...includeChain, file.filePath];
	let result;
	for (const {key, value, section} of readGitConfigEntries(file.content)) {
		if (section?.toLowerCase() === 'core') {
			result = readValue(key, value) ?? result;
		}

		if (key !== 'path' || !value || includeChain.length > MAX_INCLUDE_DEPTH || !shouldIncludeConfigSection(section, gitDirectories, file.filePath, fsImplementation)) {
			continue;
		}

		// An include is read where it stands, so a value written after it in this file wins over its own.
		const includePath = path.resolve(resolveConfigPath(value, path.dirname(file.filePath)));
		if (includeChain.includes(includePath)) {
			continue;
		}

		const includedFile = yield * readIncludedFile(includePath);
		if (includedFile) {
			result = (yield * readCoreConfigValue(includedFile, options, includeChain)) ?? result;
		}
	}

	return result;
}

const gitDirectoryFilePrefix = 'gitdir:';

const resolveGitDirectoryFromFile = (gitFilePath, content, fsImplementation) => {
	if (!content.toLowerCase().startsWith(gitDirectoryFilePrefix)) {
		return gitFilePath;
	}

	// Parsed without a regex on purpose. A pattern here has to express "everything after `gitdir:`, trimmed, on one line", and any regex that does that reintroduces the ambiguity this function used to have: the leading and trailing whitespace runs compete over the same characters, so matching grows quadratically with the file size. Keeping the path as a plain string also lets it contain spaces, which `\S+` would not.
	const value = content.slice(gitDirectoryFilePrefix.length).trim();

	// A git directory reached through a symbolic link is the same directory by another name, and Git reports it resolved, so a `gitdir:` condition written with the real path matches it. Resolving it lexically left the link in the path and no condition matched.
	return value === '' || value.includes('\n') ? gitFilePath : resolveCwd(path.resolve(path.dirname(gitFilePath), value), fsImplementation);
};

// The git directory of the repository at `gitRoot`, in every spelling Git matches a `gitdir:` condition against: where its `.git` file points, or `.git` itself. A `.git` that is a symbolic link to a directory cannot be read as a file, and Git answers for the directory it names in both spellings, the link and the directory behind it, while the path of a `.git` file is one Git matches nothing against.
function * readGitDirectories(gitRoot, fsImplementation) {
	if (!gitRoot) {
		return [];
	}

	const gitFilePath = path.join(gitRoot, '.git');

	try {
		return [resolveGitDirectoryFromFile(gitFilePath, yield gitFilePath, fsImplementation)];
	} catch {
		const resolved = resolveCwd(gitFilePath, fsImplementation);
		return resolved === gitFilePath ? [gitFilePath] : [resolved, gitFilePath];
	}
}

const readRepositoryMetadata = filePath => readFileOrSkip(filePath, true, 'git config', {regularFile: true});

// The shared repository config holds core.ignoreCase, including for a linked worktree. Without a readable repository config, keep the default used for standalone ignore files.
// Repository-level gitdir conditions match the Git directory discovered from the resolved working tree. Use that Git directory when the working tree has a symbolic-link alias.
function * readRepositoryIgnoreCase(gitRoot, fsImplementation) {
	if (!gitRoot) {
		return true;
	}

	const gitPath = path.join(gitRoot, '.git');
	let gitDirectories;
	let configuration = yield * readRepositoryMetadata(path.join(gitPath, 'config'));
	if (!configuration) {
		gitDirectories = yield * readGitDirectories(gitRoot, fsImplementation);
		const [gitDirectory] = gitDirectories;
		if (gitDirectory !== gitPath) {
			const commonDirectory = yield * readRepositoryMetadata(path.join(gitDirectory, 'commondir'));
			const configDirectory = path.resolve(gitDirectory, commonDirectory?.content.trim() ?? '');
			configuration = yield * readRepositoryMetadata(path.join(configDirectory, 'config'));
		}
	}

	if (!configuration) {
		return true;
	}

	return (yield * readCoreConfigValue(configuration, {
		gitDirectories: gitDirectories ?? [gitPath, resolveCwd(gitPath, fsImplementation)],
		readValue: (key, value) => key === 'ignorecase' ? value === undefined || /^(?:true|yes|on|1)$/iu.test(value) : undefined,
		readIncludedFile: readRepositoryMetadata,
		fs: fsImplementation,
	})) ?? false;
}

const getXdgConfigHome = () => process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');

const getGitConfigPaths = () => {
	// `globalGitignore` intentionally reads only user-level Git config. It does not try to emulate every Git config scope such as repository `.git/config` or system config. This keeps the feature boundary small and predictable while still covering the common user-level excludes file.
	//
	// `GIT_CONFIG_GLOBAL` replaces the user-level config entirely.
	if ('GIT_CONFIG_GLOBAL' in process.env) {
		const value = process.env.GIT_CONFIG_GLOBAL;
		return value ? [value] : [];
	}

	return [
		path.join(getXdgConfigHome(), 'git', 'config'),
		path.join(os.homedir(), '.gitconfig'),
	];
};

const getDefaultGlobalGitignorePath = () => path.join(getXdgConfigHome(), 'git', 'ignore');

const resolveExcludesFilePath = (excludesFileValue, workingTreeRoot) => {
	// An explicit empty value disables the global gitignore entirely.
	if (excludesFileValue === '') {
		return undefined;
	}

	// When no core.excludesFile was configured, fall back to Git's default user-level ignore file. This matches Git's behavior: the default path applies even when GIT_CONFIG_GLOBAL="" suppresses config file reading.
	// A relative value is taken from the top of the working tree, which is the directory the search starts in where there is no repository. It is not taken from the config file that declared it: git turns the value into a path under the work tree as it reads it, whichever config file it was written in, so a config in the home directory and a value naming a file there read a different file from the one git read.
	return excludesFileValue === undefined ? getDefaultGlobalGitignorePath() : resolveConfigPath(excludesFileValue, workingTreeRoot);
};

// The cwd as the shell spells it. `process.cwd()` is the directory behind every symbolic link, and the shell keeps the spelling it was reached through in `PWD`, which Git reads too.
const getLogicalCwd = (cwd, fsImplementation) => {
	const {PWD} = process.env;
	return PWD && cwd === process.cwd() && path.isAbsolute(PWD) && resolveCwd(PWD, fsImplementation) === cwd ? PWD : cwd;
};

function * readGlobalGitignoreFile(cwd, gitRoot, suppressErrors, fsImplementation) {
	const gitDirectories = yield * readGitDirectories(gitRoot, fsImplementation);
	// Git tests a condition against the git directory it really is first, and then against the one spelled from $PWD, so a condition written with a symbolic link to the repository matches from the top of the work tree, where the git directory is `.git` in that spelling. The `$PWD` spelling is tried for every `.git` entry that is a directory, the plain one, the linked one, and the broken one, and not for a `.git` file, whose path Git matches nothing against.
	const logicalCwd = getLogicalCwd(cwd, fsImplementation);
	if (
		gitRoot
		&& logicalCwd !== gitRoot
		&& gitDirectories.includes(path.join(gitRoot, '.git'))
		&& resolveCwd(logicalCwd, fsImplementation) === gitRoot
	) {
		gitDirectories.push(path.join(logicalCwd, '.git'));
	}

	// The config files are read in order, so the first one that cannot be read is the one reported. Git reads a relative path in them, `GIT_CONFIG_GLOBAL` included, from the top of the work tree.
	const workingTreeRoot = gitRoot ?? cwd;
	let excludesFile;
	for (const gitConfigPath of getGitConfigPaths()) {
		// Git skips a user-level config file it may not read, and fails on an include it may not read.
		const config = yield * readFileOrSkip(path.resolve(workingTreeRoot, gitConfigPath), suppressErrors, 'git config', {skipsAccessError: true});
		if (config) {
			excludesFile = (yield * readCoreConfigValue(config, {
				gitDirectories,
				readValue: (key, value) => key === 'excludesfile' ? value : undefined,
				readIncludedFile: filePath => readFileOrSkip(filePath, suppressErrors, 'git config'),
				fs: fsImplementation,
			})) ?? excludesFile;
		}
	}

	const filePath = resolveExcludesFilePath(excludesFile, workingTreeRoot);
	if (filePath === undefined) {
		return undefined;
	}

	const file = yield * readFileOrSkip(filePath, suppressErrors);

	// Git reads an optional path that is not there as no value at all, so the default ignore file applies.
	return file === undefined && excludesFile?.startsWith(':(optional)') ? (yield * readFileOrSkip(getDefaultGlobalGitignorePath(), suppressErrors)) : file;
}

export const getGlobalGitignoreFile = (options = {}) => {
	const cwd = normalizeCwdOption(options.cwd) ?? process.cwd();
	const gitRoot = findGitRootSync(resolveCwd(cwd, options.fs), options.fs);
	return runSync(readGlobalGitignoreFile(cwd, gitRoot, options.suppressErrors, options.fs), getReadFileSyncMethod(options.fs));
};

export const getGlobalGitignoreFileAsync = async (options = {}) => {
	const cwd = normalizeCwdOption(options.cwd) ?? process.cwd();
	const resolvedCwd = await resolveCwdAsync(cwd, options.fs);
	const gitRoot = await findGitRoot(resolvedCwd, options.fs);
	return runAsync(readGlobalGitignoreFile(cwd, gitRoot, options.suppressErrors, options.fs), getReadFileMethod(options.fs));
};

/**
Ignore files at or above the cwd can be located without traversing anything.

Reading them before searching for the nested ones lets the search itself skip whole ignored directories. Otherwise the recursive search for ignore files walks even the directories that the same `.gitignore` excludes, so a large ignored directory (a mounted share, a build output) is enumerated on every call.
@param {string[]} patterns - Patterns used to find ignore files.
@param {{cwd: string}} normalizedOptions - Discovery options containing the resolved cwd.
@param {string | undefined} gitRoot - The repository root, when known.
*/
const getKnownIgnoreFilePaths = (patterns, normalizedOptions, gitRoot) => {
	const isGitignoreSearch = patterns.includes(GITIGNORE_FILES_PATTERN);
	if (!isGitignoreSearch) {
		return [];
	}

	return gitRoot
		? getParentGitignorePaths(gitRoot, normalizedOptions.cwd)
		: [path.join(normalizedOptions.cwd, '.gitignore')];
};

const getKnownIgnoreFileSearchOptions = (patterns, normalizedOptions) => ({
	...normalizedOptions,
	ignore: [
		...normalizedOptions.ignore,
		// Keep negative search patterns active when the known candidates are matched independently.
		...patterns
			.filter(pattern => isNegativeGlob(pattern))
			.map(pattern => pattern.slice(1)),
	],
});

// Whether an `ignore` pattern names a known ignore file above the cwd, which stops it from being read: an absolute pattern by its absolute path, in either spelling of the cwd, and a relative one by its path from the cwd, such as `../.gitignore`.
const isExcludedAboveTheCwd = (filePath, {cwd, requestedCwd, ignore, fs: fsImplementation}) => {
	const relativePath = toPosixPath(path.relative(cwd, filePath));
	const absolutePaths = [toPosixPath(filePath)];
	const requestedFilePath = path.resolve(requestedCwd, relativePath);
	// An inferred parent spelling is an alias only when it names the real source directory.
	if (requestedFilePath !== filePath && resolveCwd(path.dirname(requestedFilePath), fsImplementation) === path.dirname(filePath)) {
		absolutePaths.push(toPosixPath(requestedFilePath));
	}

	return ignore.some(pattern => {
		// A `.` or `..` in the pattern is resolved by text, so `sub/../.gitignore` names the file it reaches. A leading pair of slashes opens a UNC path on Windows, which the POSIX `normalize` would fold into one.
		const isUncPath = pattern.startsWith('//') && !pattern.startsWith('///');
		const normalizedPattern = `${isUncPath ? '/' : ''}${path.posix.normalize(pattern)}`;
		return path.isAbsolute(pattern)
			? absolutePaths.some(absolutePath => micromatch.isMatch(absolutePath, normalizedPattern, {dot: true}))
			: micromatch.isMatch(relativePath, normalizedPattern, {dot: true});
	});
};

// The searches that find which known ignore files are there to read, each with the `cwd` its results are relative to.
//
// The ones inside the cwd are looked for with the search's own options, so a cwd-relative exclusion such as `.gitignore` still applies to them. A file above the cwd is looked for by its name from its own directory: the caller's `ignore` patterns are relative to the cwd and say nothing about it, while matched against its absolute path `**/build/**` hid the ignore files of a repository inside a directory called `build`. And its directory is a name rather than a pattern, which fast-glob cannot always match once escaped, as with `+(x)`.
const getKnownIgnoreFileSearches = (knownPaths, patterns, normalizedOptions) => {
	normalizedOptions = getKnownIgnoreFileSearchOptions(patterns, normalizedOptions);
	const {cwd} = normalizedOptions;
	const searches = knownPaths
		.filter(filePath => !isPathInside(filePath, cwd) && !isExcludedAboveTheCwd(filePath, normalizedOptions))
		.map(filePath => ({
			patterns: [fastGlob.escapePath(path.basename(filePath))],
			options: {...normalizedOptions, cwd: path.dirname(filePath), ignore: []},
		}));

	const inside = knownPaths.filter(filePath => isPathInside(filePath, cwd));
	if (inside.length > 0) {
		searches.push({
			patterns: inside.map(filePath => fastGlob.convertPathToPattern(path.relative(cwd, filePath))),
			options: normalizedOptions,
		});
	}

	return searches;
};

const keepFoundPaths = (knownPaths, foundPaths) => {
	const found = new Set(foundPaths);
	return knownPaths.filter(filePath => found.has(path.resolve(filePath)));
};

const filterKnownIgnoreFilePathsAsync = async (knownPaths, patterns, normalizedOptions) => {
	const foundPaths = await Promise.all(getKnownIgnoreFileSearches(knownPaths, patterns, normalizedOptions).map(async search => {
		const matches = await globIgnoreFiles(search.patterns, search.options);
		return matches.map(filePath => path.resolve(search.options.cwd, filePath));
	}));

	return keepFoundPaths(knownPaths, foundPaths.flat());
};

const filterKnownIgnoreFilePathsSync = (knownPaths, patterns, normalizedOptions) => {
	const foundPaths = getKnownIgnoreFileSearches(knownPaths, patterns, normalizedOptions).flatMap(search => globIgnoreFilesSync(search.patterns, search.options)
		.map(filePath => path.resolve(search.options.cwd, filePath)));

	return keepFoundPaths(knownPaths, foundPaths);
};

const getIgnoreFileSearchPrune = (searchPatterns, files, normalizedOptions, gitRoot) => {
	// The rules used for pruning are relative to the cwd. They cannot safely skip paths reached by an absolute or parent-relative search.
	if (files.length === 0 || searchPatterns.some(pattern => !isNegativeGlob(pattern) && (path.isAbsolute(pattern) || pattern.split('/').includes('..')))) {
		return {patterns: [], guardNames: []};
	}

	const {cwd} = normalizedOptions;
	const baseDir = getBaseDirectory(files, cwd, gitRoot);
	const patternGroups = getIgnorePatternGroups(files, baseDir, normalizedOptions.ignoreCase);
	const matcher = createIgnoreMatcher(patternGroups, cwd, baseDir, normalizedOptions);

	// Custom ignore files can live anywhere, including beside the cwd, so only a pure `.gitignore` search may treat the rules at or above the cwd as complete.
	const gitignoreOnlySearch = searchPatterns.every(pattern => pattern === GITIGNORE_FILES_PATTERN);

	return buildPrunePatternsAndGuards(getIgnoreRules(files, baseDir), matcher, cwd, {
		gitignoreOnlySearch,
		ignoreFileSearchPatterns: searchPatterns,
		fs: normalizedOptions.fs,
	});
};

const withPrunedSearch = (normalizedOptions, prunePatterns) => prunePatterns.length === 0
	? normalizedOptions
	: {...normalizedOptions, ignore: [...normalizedOptions.ignore, ...prunePatterns]};

// Git gives the pattern in the ignore file closest to a path precedence over the ones above it, and the order the files are returned in is the order their rules are added to the matcher, so a directory's own ignore file has to come before those below it. Depth first, then the path: the search runs concurrently and returns what it finds in an order that differs from one call to the next, so the order of files that share a depth has to be established rather than inherited.
const depthOf = filePath => filePath.split(path.sep).length;

// An ignore file the caller names above the cwd is found by the search, after the ones at or above the cwd that were read first, and the closer file has to come last. The sort is stable, so the files of one directory keep their order.
const byDepth = files => files.toSorted((a, b) => depthOf(a.filePath) - depthOf(b.filePath));

const byDepthThenPath = (a, b) => {
	const depthDifference = depthOf(a) - depthOf(b);
	if (depthDifference !== 0) {
		return depthDifference;
	}

	return a < b ? -1 : (a > b ? 1 : 0);
};

// The known ignore files have already been read; only the newly discovered ones are left. The search hands an absolute match back in the spelling the caller gave the cwd, and a file read in that spelling sits outside the resolved base its rules are read against, so they named nothing. It is spelled from the resolved cwd instead. A file outside the cwd, such as one the caller names above it, is spelled from its resolved directory for the same reason.
const getUnreadPaths = (childPaths, knownPaths, {cwd, requestedCwd, fs: fsImplementation, includesDirectory}) => {
	const alreadyRead = new Set(knownPaths.map(filePath => path.resolve(filePath)));
	const inResolvedCwd = filePath => {
		if (isInsideOrEqual(filePath, requestedCwd)) {
			return path.resolve(cwd, path.relative(requestedCwd, filePath));
		}

		return isInsideOrEqual(filePath, cwd) ? filePath : path.join(resolveCwd(path.dirname(filePath), fsImplementation), path.basename(filePath));
	};

	return [...new Set(childPaths.map(filePath => inResolvedCwd(path.resolve(cwd, filePath))))]
		.filter(filePath => !alreadyRead.has(filePath) && (!includesDirectory || includesDirectory(path.dirname(filePath))))
		.toSorted(byDepthThenPath);
};

const collectIgnoreFileArtifactsAsync = async (patterns, options, shouldIncludeParentIgnoreFiles, discoveryOptions) => {
	const requestedCwd = normalizeCwdOption(options?.cwd) ?? process.cwd();
	const cwd = await resolveCwdAsync(requestedCwd, options?.fs);
	const normalizedOptions = normalizeOptions(options, discoveryOptions, cwd);
	normalizedOptions.fs = toAsyncSearchFileSystem(normalizedOptions.fs);
	patterns = patternsFromResolvedCwd(expandIgnoreFilePatterns(toPatternsArray(patterns)), normalizedOptions);
	normalizedOptions.ignore = patternsFromResolvedCwd(normalizedOptions.ignore, normalizedOptions);
	const readFileMethod = getReadFileMethod(normalizedOptions.fs);
	const gitRoot = shouldIncludeParentIgnoreFiles || options?.globalGitignore || patterns.some(pattern => !isNegativeGlob(pattern) && hasGitignoreBasename(pattern))
		? await findGitRoot(normalizedOptions.cwd, normalizedOptions.fs)
		: undefined;
	normalizedOptions.ignoreCase = await runAsync(
		readRepositoryIgnoreCase(gitRoot, normalizedOptions.fs),
		readFileMethod,
		getReadRegularFileMethod(normalizedOptions.fs, readFileMethod),
	);
	const globalIgnoreFile = options?.globalGitignore
		? await runAsync(readGlobalGitignoreFile(normalizedOptions.requestedCwd, gitRoot, options.suppressErrors, normalizedOptions.fs), readFileMethod)
		: undefined;

	const knownPaths = await filterKnownIgnoreFilePathsAsync(
		getKnownIgnoreFilePaths(patterns, normalizedOptions, shouldIncludeParentIgnoreFiles ? gitRoot : undefined),
		patterns,
		normalizedOptions,
	);
	const knownFiles = await readIgnoreFilesSafely(knownPaths, readFileMethod, normalizedOptions.reportUnreadableIgnoreFiles);
	const {patterns: prunePatterns, guardNames} = getIgnoreFileSearchPrune(patterns, knownFiles, normalizedOptions, gitRoot);

	const childPaths = await globIgnoreFiles(patterns, withPrunedSearch(normalizedOptions, prunePatterns));
	let childFiles = await readIgnoreFilesSafely(getUnreadPaths(childPaths, knownPaths, normalizedOptions), readFileMethod, normalizedOptions.reportUnreadableIgnoreFiles);

	// A negation found by the pruned search can re-include a directory the prune patterns skipped, hiding the ignore files inside it. Repeat the search without pruning when that happens; a single unpruned pass finds everything, so once is enough.
	if (guardNames.length > 0 && negationsCouldRescue(getIgnoreRules(childFiles, getBaseDirectory(childFiles, normalizedOptions.cwd, gitRoot)), guardNames)) {
		const allPaths = await globIgnoreFiles(patterns, normalizedOptions);
		const alreadyRead = [...knownPaths, ...childFiles.map(file => file.filePath)];
		childFiles = [...childFiles, ...await readIgnoreFilesSafely(getUnreadPaths(allPaths, alreadyRead, normalizedOptions), readFileMethod, normalizedOptions.reportUnreadableIgnoreFiles)];
	}

	return {
		files: byDepth([...knownFiles, ...childFiles]), normalizedOptions, gitRoot, globalIgnoreFile,
	};
};

const collectIgnoreFileArtifactsSync = (patterns, options, shouldIncludeParentIgnoreFiles, discoveryOptions) => {
	const normalizedOptions = normalizeOptions(options, discoveryOptions);
	normalizedOptions.fs = toSyncSearchFileSystem(normalizedOptions.fs);
	patterns = patternsFromResolvedCwd(expandIgnoreFilePatterns(toPatternsArray(patterns)), normalizedOptions);
	normalizedOptions.ignore = patternsFromResolvedCwd(normalizedOptions.ignore, normalizedOptions);
	const readFileSyncMethod = getReadFileSyncMethod(normalizedOptions.fs);
	const gitRoot = shouldIncludeParentIgnoreFiles || options?.globalGitignore || patterns.some(pattern => !isNegativeGlob(pattern) && hasGitignoreBasename(pattern))
		? findGitRootSync(normalizedOptions.cwd, normalizedOptions.fs)
		: undefined;
	normalizedOptions.ignoreCase = runSync(
		readRepositoryIgnoreCase(gitRoot, normalizedOptions.fs),
		readFileSyncMethod,
		getReadRegularFileSyncMethod(normalizedOptions.fs, readFileSyncMethod),
	);
	const globalIgnoreFile = options?.globalGitignore
		? runSync(readGlobalGitignoreFile(normalizedOptions.requestedCwd, gitRoot, options.suppressErrors, normalizedOptions.fs), readFileSyncMethod)
		: undefined;

	const knownPaths = filterKnownIgnoreFilePathsSync(
		getKnownIgnoreFilePaths(patterns, normalizedOptions, shouldIncludeParentIgnoreFiles ? gitRoot : undefined),
		patterns,
		normalizedOptions,
	);
	const knownFiles = readIgnoreFilesSafelySync(knownPaths, readFileSyncMethod, normalizedOptions.reportUnreadableIgnoreFiles);
	const {patterns: prunePatterns, guardNames} = getIgnoreFileSearchPrune(patterns, knownFiles, normalizedOptions, gitRoot);

	const childPaths = globIgnoreFilesSync(patterns, withPrunedSearch(normalizedOptions, prunePatterns));
	let childFiles = readIgnoreFilesSafelySync(getUnreadPaths(childPaths, knownPaths, normalizedOptions), readFileSyncMethod, normalizedOptions.reportUnreadableIgnoreFiles);

	// See `collectIgnoreFileArtifactsAsync`: a rescuing negation means the pruned search may have missed files.
	if (guardNames.length > 0 && negationsCouldRescue(getIgnoreRules(childFiles, getBaseDirectory(childFiles, normalizedOptions.cwd, gitRoot)), guardNames)) {
		const allPaths = globIgnoreFilesSync(patterns, normalizedOptions);
		const alreadyRead = [...knownPaths, ...childFiles.map(file => file.filePath)];
		childFiles = [...childFiles, ...readIgnoreFilesSafelySync(getUnreadPaths(allPaths, alreadyRead, normalizedOptions), readFileSyncMethod, normalizedOptions.reportUnreadableIgnoreFiles)];
	}

	return {
		files: byDepth([...knownFiles, ...childFiles]), normalizedOptions, gitRoot, globalIgnoreFile,
	};
};

// The search reports a `cwd` that is not a directory as a filesystem error, so it is checked here to give the same message the glob functions do. The `gitignore` option asks for the same treatment the glob functions give it, which includes the ignore files above the cwd, and the glob functions look for those by naming `.gitignore` among the patterns they search for. A search that named another ignore file read none of them, and answered about a path above the cwd as if there were no rule there.
const withGitignorePattern = (patterns, gitignore) => gitignore
	? [...patterns, GITIGNORE_FILES_PATTERN]
	: patterns;

// The global ignore file is read through a matcher of its own, which the predicate would have to weigh against the rules of the files it found, the way the glob functions weigh it. It is not part of what these functions read, so a caller who passes it is told so rather than handed an answer that does not know the file exists.
const assertNoGlobalGitignore = options => {
	if (options?.globalGitignore) {
		throw new TypeError('The `globalGitignore` option is not read by the predicate functions. Use `globby()` or `globbySync()` for it');
	}
};

export const isIgnoredByIgnoreFiles = async (patterns, options) => {
	assertNoGlobalGitignore(options);
	await checkCwdOptionAsync(normalizeCwdOption(options?.cwd), options?.fs);
	const {files, normalizedOptions, gitRoot} = await collectIgnoreFileArtifactsAsync(
		withGitignorePattern(toPatternsArray(patterns), Boolean(options?.gitignore)),
		options,
		Boolean(options?.gitignore),
	);
	return buildIgnoreResult(files, normalizedOptions, gitRoot).predicate;
};

export const isIgnoredByIgnoreFilesSync = (patterns, options) => {
	assertNoGlobalGitignore(options);
	checkCwdOption(normalizeCwdOption(options?.cwd), options?.fs);
	const {files, normalizedOptions, gitRoot} = collectIgnoreFileArtifactsSync(
		withGitignorePattern(toPatternsArray(patterns), Boolean(options?.gitignore)),
		options,
		Boolean(options?.gitignore),
	);
	return buildIgnoreResult(files, normalizedOptions, gitRoot).predicate;
};

const getIgnorePatternGroups = (files, baseDir, gitIgnoreCase) => {
	// Git rules with core.ignoreCase=false match the spelling of the result. On a case-insensitive filesystem, use the on-disk case in literal paths.
	const groups = [];
	for (const file of files) {
		const ignoreCase = file.isGitignore ? gitIgnoreCase : true;
		const group = groups.at(-1);
		if (group?.ignoreCase === ignoreCase) {
			group.files.push(file);
		} else {
			groups.push({ignoreCase, files: [file]});
		}
	}

	return groups.map(({ignoreCase, files: groupFiles}) => ({
		ignoreCase,
		patterns: groupFiles.flatMap(file => parseIgnoreFile(file.directory, file.lines, baseDir)),
	}));
};

/**
Read ignore files and return both patterns and predicate.
This avoids reading the same files twice (once for patterns, once for filtering).

@param {string[]} patterns - Patterns to find ignore files
@param {object} options - Options object
@param {boolean} [shouldIncludeParentIgnoreFiles=false] - Whether to search for parent .gitignore files
@param {function(string): object} [getDiscoveryScope] - Computes discovery depth and relevant directories from the resolved cwd.
@returns {Promise<ReturnType<typeof buildIgnoreResult>>} The collected rules and their matcher.
*/
export const getIgnorePatternsAndPredicate = async (patterns, options, shouldIncludeParentIgnoreFiles = false, getDiscoveryScope) => {
	const {files, normalizedOptions, gitRoot, globalIgnoreFile} = await collectIgnoreFileArtifactsAsync(
		patterns,
		options,
		shouldIncludeParentIgnoreFiles,
		{suppressDiscoveryErrors: true, getDiscoveryScope},
	);

	return buildIgnoreResult(files, normalizedOptions, gitRoot, globalIgnoreFile);
};

/**
Read ignore files and return both patterns and predicate (sync version).

@param {string[]} patterns - Patterns to find ignore files
@param {object} options - Options object
@param {boolean} [shouldIncludeParentIgnoreFiles=false] - Whether to search for parent .gitignore files
@param {function(string): object} [getDiscoveryScope] - Computes discovery depth and relevant directories from the resolved cwd.
@returns {ReturnType<typeof buildIgnoreResult>} The collected rules and their matcher.
*/
export const getIgnorePatternsAndPredicateSync = (patterns, options, shouldIncludeParentIgnoreFiles = false, getDiscoveryScope) => {
	const {files, normalizedOptions, gitRoot, globalIgnoreFile} = collectIgnoreFileArtifactsSync(
		patterns,
		options,
		shouldIncludeParentIgnoreFiles,
		{suppressDiscoveryErrors: true, getDiscoveryScope},
	);

	return buildIgnoreResult(files, normalizedOptions, gitRoot, globalIgnoreFile);
};

// These answer the question git answers, which for a path below the repository root includes the ignore files above the cwd, so the search for those is always on here.
export const isGitIgnored = options => isIgnoredByIgnoreFiles(GITIGNORE_FILES_PATTERN, {...options, gitignore: true});
export const isGitIgnoredSync = options => isIgnoredByIgnoreFilesSync(GITIGNORE_FILES_PATTERN, {...options, gitignore: true});
