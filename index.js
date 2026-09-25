import fs from 'node:fs';
import process from 'node:process';
import nodePath from 'node:path';
import {Readable} from 'node:stream';
import mergeStreams from '@sindresorhus/merge-streams';
import fastGlob from 'fast-glob';
import {
	GITIGNORE_FILES_PATTERN,
	getIgnorePatternsAndPredicate,
	getIgnorePatternsAndPredicateSync,
} from './ignore.js';
import {
	assertStringArray,
	expandBraces,
	toSearchFileSystem,
	toAsyncSearchFileSystem,
	toSyncSearchFileSystem,
	filterDirectoryReads,
	checkCwdOption,
	checkCwdOptionAsync,
	escapeLiteralPatternText,
	isNegativePattern,
	isNegativeGlob,
	getStaticAbsolutePathPrefix,
	normalizeCwdOption,
	toPosixPath,
	unescapePath,
	normalizeNegativePattern,
	adjustIgnorePatternsForParentDirectories,
	buildPrunePatternsAndGuards,
	convertIgnorePatternsForIgnoreFileSearch,
	toPatternsArray,
	toIgnorePatterns,
	getStatSyncMethod,
	getAsyncStatMethod,
	getLstatSyncMethod,
	getAsyncLstatMethod,
	resolveCwd,
} from './utilities.js';

// A search that does not follow symbolic links does not walk into descendant links, so those are asked about with `lstat`: `stat` follows them, and a link the search will not walk into is not a directory to widen a pattern into. The cwd is already the selected search base, so it is asked about with `stat` either way.
const isDirectory = async (path, fsMethod, statLink) => {
	try {
		let stats = await fsMethod(path);
		if (statLink && stats?.isSymbolicLink?.()) {
			stats = await statLink(path);
		}

		return Boolean(stats?.isDirectory());
	} catch {
		return false;
	}
};

const isDirectorySync = (path, fsMethod, statLink) => {
	try {
		let stats = fsMethod(path);
		if (statLink && stats?.isSymbolicLink?.()) {
			stats = statLink(path);
		}

		return Boolean(stats?.isDirectory());
	} catch {
		return false;
	}
};

// A `..` is resolved by text, the way the search resolves it when it walks, so `src/../b` names `b`.
// Decode the escapes from `convertPathToPattern` for the filesystem check. The round trip recognizes literal paths; other patterns keep their original text or return no probe when a parent step after a wildcard is unsafe.
// Glob text already uses forward slashes, so POSIX escaping distinguishes literal names from wildcards on every platform.
const normalizePathForDirectoryGlob = (filePath, cwd) => {
	const literalPath = unescapePath(filePath);
	if (fastGlob.posix.convertPathToPattern(literalPath) === filePath) {
		return nodePath.resolve(cwd, literalPath);
	}

	// A `..` after a wildcard steps out of whatever the wildcard matched, which is no one directory, so such a pattern is never a directory to expand: resolved by text, `**/../src` named `src`.
	const segments = filePath.split('/');
	const lastParentIndex = segments.lastIndexOf('..');
	return lastParentIndex !== -1 && segments.slice(0, lastParentIndex).some(segment => segment !== '' && fastGlob.isDynamicPattern(segment)) ? undefined : nodePath.resolve(cwd, filePath);
};

// A trailing separator says the same thing about a directory as its absence does, and the rest of the expansion accepts it, so it is read here too: `**/deep/` and `x/deep/` both name a directory that `**/deep` names.
const shouldExpandGlobstarDirectory = pattern => {
	const match = pattern.match(/(?:^|\/)\*\*\/(?<directory>[^/]+)\/?$/u);
	if (!match) {
		return false;
	}

	const dirname = match.groups.directory;

	// A `(` opens a group whatever it follows, whether it is bare or after the sign of an extglob, so a name carrying one names a pattern rather than a directory. Expanding it rewrote the pattern to the contents of a directory it never named, which is what a globstar followed by an extglob is not.
	const hasWildcards = /[*?[\]{}]/u.test(dirname) || /(?<!\\)\(/u.test(dirname);
	// A name with an extension usually names a file. Keep expanding dot-prefixed names, which can name hidden directories such as `.config.local`.
	const hasExtension = !dirname.startsWith('.') && Boolean(nodePath.extname(dirname));

	return !hasWildcards && !hasExtension;
};

const getDirectoryGlob = (directoryPath, {files, extensions, globstar = true}, isInferred = false) => {
	// A leading dot is how an extension is usually written, and a second one would make the pattern match a name ending in two dots rather than a file with that extension.
	const names = extensions?.map(extension => extension.replace(/^\./u, '')) ?? [];
	const extensionGlob = names.length > 0 ? `.${names.length > 1 ? `{${names.join(',')}}` : names[0]}` : '';
	// A name with an extension or a literal dotfile name such as `.gitignore` is complete. An extensionless pattern such as `.*` still takes the requested extension.
	const isWholeName = file => {
		const basename = nodePath.posix.basename(file);
		return nodePath.posix.extname(basename) !== '' || (basename.startsWith('.') && (
			!fastGlob.isDynamicPattern(basename)
			|| fastGlob.posix.convertPathToPattern(unescapePath(basename)) === basename
		));
	};

	// A list of file names asks for those names. Without one, every file with one of the extensions is asked for, and a list that is empty on its own asks for nothing. An empty list beside extensions is the same as leaving it out, so the extensions are what is asked for.
	if (files?.length > 0) {
		return files.map(file => nodePath.posix.join(directoryPath, `**/${isWholeName(file) ? file : `${file}${extensionGlob}`}`));
	}

	// A search for the files with an extension asks for those files and not for the directory that holds them, so the directory is only added when nothing narrows the expansion. `dir/**` names what is below `dir` and not `dir` itself, so without it a directory the caller asked for is missing from a result that is allowed to hold directories, which `onlyFiles: false` and `onlyDirectories: true` both are.
	if (files === undefined && names.length === 0) {
		// Fast-glob can match a file with `**/dir/**` without consuming the final globstar. Require a descendant when the trailing separator is the only evidence that the match must be a directory.
		const descendants = isInferred && globstar && directoryPath.endsWith('/') ? '**/*' : '**';
		return [directoryPath, nodePath.posix.join(directoryPath, descendants)];
	}

	return names.length > 0 ? [nodePath.posix.join(directoryPath, `**/*${extensionGlob}`)] : [];
};

// A leading `!` in an ignore pattern negates what follows, so such a pattern names something that is not to be excluded and there is nothing in it to widen. `expandDirectories` widens a pattern naming a real directory, such as `build` to `build/**`, so that the files inside it go with it, and widening a negation leaves the sign in front of everything the directory holds, which excludes it instead: an `ignore` list of nothing but negations dropped the directory it named.
const directoryToGlob = async (directoryPaths, options) => {
	const {cwd = process.cwd(), fs: fsImplementation, followSymbolicLinks = true, expandExcludedLinks} = options;
	const globs = await Promise.all(directoryPaths.map(async directoryPath => {
		const pathToCheck = isNegativePattern(directoryPath) ? undefined : normalizePathForDirectoryGlob(directoryPath, cwd);
		if (pathToCheck === undefined) {
			return directoryPath;
		}

		// Expand globstar directory patterns like **/dirname to **/dirname/**
		if (shouldExpandGlobstarDirectory(directoryPath)) {
			return getDirectoryGlob(directoryPath, options, true);
		}

		// The selected cwd is a directory even when its own path is a symbolic link; only descendant links are left unexpanded.
		const fsMethod = followSymbolicLinks || pathToCheck === nodePath.resolve(cwd)
			? getAsyncStatMethod(fsImplementation)
			: getAsyncLstatMethod(fsImplementation);
		const statLink = expandExcludedLinks && !followSymbolicLinks ? getAsyncStatMethod(fsImplementation) : undefined;
		return (await isDirectory(pathToCheck, fsMethod, statLink)) ? getDirectoryGlob(directoryPath, options) : directoryPath;
	}));

	return globs.flat();
};

const directoryToGlobSync = (directoryPaths, options) => {
	const {cwd = process.cwd(), fs: fsImplementation, followSymbolicLinks = true, expandExcludedLinks} = options;
	return directoryPaths.flatMap(directoryPath => {
		// See `directoryToGlob` for what a negated pattern is left as.
		const pathToCheck = isNegativePattern(directoryPath) ? undefined : normalizePathForDirectoryGlob(directoryPath, cwd);
		if (pathToCheck === undefined) {
			return directoryPath;
		}

		// Expand globstar directory patterns like **/dirname to **/dirname/**
		if (shouldExpandGlobstarDirectory(directoryPath)) {
			return getDirectoryGlob(directoryPath, options, true);
		}

		// The selected cwd is a directory even when its own path is a symbolic link; only descendant links are left unexpanded.
		const fsMethod = followSymbolicLinks || pathToCheck === nodePath.resolve(cwd)
			? getStatSyncMethod(fsImplementation)
			: getLstatSyncMethod(fsImplementation);
		const statLink = expandExcludedLinks && !followSymbolicLinks ? getStatSyncMethod(fsImplementation) : undefined;
		return isDirectorySync(pathToCheck, fsMethod, statLink) ? getDirectoryGlob(directoryPath, options) : directoryPath;
	});
};

// A `null` options object asks for as little as an absent one does, and reading a property off it said nothing more than which property was read.
const normalizeOptions = options => {
	options ??= {};

	options = {
		...options,
		ignore: toIgnorePatterns(options.ignore),
		expandDirectories: options.expandDirectories ?? true,
		cwd: normalizeCwdOption(options.cwd),

		// A search reads the tree with the methods the fs object owns. Doing it here as well as in the search for the ignore files covers the search itself.
		fs: toSearchFileSystem(options.fs),
	};

	return options;
};

const normalizeArguments = function_ => async (patterns, options) => {
	patterns = toPatternsArray(patterns);
	options = normalizeOptions(options);
	await checkCwdOptionAsync(options.cwd, options.fs);
	return function_(patterns, options);
};

const normalizeArgumentsSync = function_ => (patterns, options) => {
	patterns = toPatternsArray(patterns);
	options = normalizeOptions(options);
	checkCwdOption(options.cwd, options.fs);
	return function_(patterns, options);
};

const getIgnoreFilesPatterns = options => {
	const {ignoreFiles, gitignore} = options;

	// The option is named in the error rather than the patterns argument, which is a different option and a different mistake.
	const patterns = ignoreFiles ? toPatternsArray(ignoreFiles, 'The `ignoreFiles` option') : [];
	if (gitignore) {
		patterns.push(GITIGNORE_FILES_PATTERN);
	}

	return patterns;
};

// The search tests every entry against every prune pattern, so past a few hundred of them, which a repository with an ignore file in each of many directories reaches, they cost more than the directories they skip save. The rules come in the order of their files, shallowest first, so the patterns kept are the ones that reach the most.
const MAXIMUM_PRUNE_PATTERNS = 200;

const buildIgnoreFilterResult = ({options, cwd, ignoreResult: {patterns, rules, matcher, predicate}, createFilter}) => {
	// A matcher holding no exclusion rule excludes nothing, including one holding only negations, and asking one is slow enough to show: it answers `false` for every path at a cost of a quarter of a millisecond, which a repository whose ignore files say nothing pays for every file it returns. Nothing is asked in that case, and the filter only dedupes.
	// One matcher scans the combined rules once per path, so a local negation also overrides a global directory rule without separate ancestor checks.
	const finalPredicate = patterns.some(pattern => !isNegativePattern(pattern)) ? predicate : false;

	// Patterns fast-glob can use to skip ignored directories while traversing. The predicate below stays authoritative, so this only ever needs to be safe, never exhaustive. They are returned separately from `options.ignore` so they skip directory expansion and the parent-directory adjustment, which would rebase them outside the scope their ignore files govern.
	const {patterns: pruneIgnorePatterns} = options.caseSensitiveMatch === false
		? {patterns: []}
		: buildPrunePatternsAndGuards(rules, matcher, cwd, {fs: options.fs, baseNameMatch: options.baseNameMatch});

	// Fast-glob already filters out directories in file-only searches. It defaults to onlyFiles and gives onlyDirectories precedence.
	const {onlyFiles = true, onlyDirectories} = options;
	// Only rules ending in a slash distinguish files from directories. Check the matcher patterns so this includes directory-only negations and rules from every source.
	const needsDirectoryCheck = (!onlyFiles || onlyDirectories) && patterns.some(pattern => pattern.endsWith('/'));
	const directoryCheck = needsDirectoryCheck
		? {
			cwd: toPosixPath(nodePath.resolve(cwd)),
			// In a native mixed search, unmarked entries are already known to be non-directories. An adapter's directory entries and metadata can describe different types.
			useDirectoryMarks: !onlyDirectories && !options.fs,
		}
		: undefined;
	return {
		pruneIgnorePatterns: pruneIgnorePatterns.slice(0, MAXIMUM_PRUNE_PATTERNS),
		directoryPredicate: options.caseSensitiveMatch === false ? finalPredicate : undefined,
		markDirectoriesForFilter: finalPredicate && directoryCheck?.useDirectoryMarks,
		filter: createFilter(finalPredicate, options.fs, directoryCheck),
	};
};

// A result search can start above an ignore search and reach down into it. Sibling searches do not overlap.
const getRelativeDirectoryDepth = (base, directory) => {
	const relative = toPosixPath(nodePath.relative(base, directory));
	if (relative === '') {
		return 0;
	}

	if (nodePath.isAbsolute(relative)) {
		return -Infinity;
	}

	const segments = relative.split('/');
	if (segments[0] !== '..') {
		return segments.length;
	}

	return segments.every(segment => segment === '..') ? -segments.length : -Infinity;
};

// Fast-glob counts `deep` from each expanded dynamic task's base. Its first level returns entries directly in that base. Static tasks inspect each positive path directly, even when task bases are merged, so each static target needs the rules from its parent directory.
const getResultDirectories = (tasks, cwd) => tasks
	.flatMap(({dynamic, base, positive}) => {
		const directories = dynamic ? [base] : positive.map(pattern => nodePath.posix.dirname(pattern));
		return directories.map(directory => ({path: nodePath.resolve(cwd, unescapePath(directory)), dynamic}));
	});

const getAbsoluteAlternatives = (pattern, {braceExpansion}) => {
	const alternatives = braceExpansion !== false && pattern.includes('{') ? expandBraces(pattern) : [pattern];
	return alternatives.filter(alternative => nodePath.isAbsolute(alternative));
};

const hasAbsolutePattern = ({patterns, options}) => patterns.some(pattern => getAbsoluteAlternatives(pattern, options).length > 0);

const hasRelativePathSteps = pattern => pattern.split('/').some((segment, index) => segment === '..' || (index > 0 && segment === '.'));

const getDiscoveryExclusions = (tasks, cwd, {globstar = true}) => {
	const [firstTask, ...otherTasks] = tasks;
	if (!firstTask) {
		return [];
	}

	const resultPatterns = tasks.flatMap(task => task.positive);
	const relativeResults = resultPatterns.every(pattern => !nodePath.isAbsolute(pattern));
	const isOutsideCwd = pattern => nodePath.isAbsolute(pattern) && getRelativeDirectoryDepth(cwd, nodePath.resolve(unescapePath(pattern))) < 0;
	// Discovery starts at the cwd. Results reached through another spelling may use different exclusions.
	if (resultPatterns.some(pattern => hasRelativePathSteps(pattern) || isOutsideCwd(pattern))) {
		return [];
	}

	// A bare exclusion only prunes a directory when the result walk reaches it from above.
	const canPruneBareDirectory = relativeResults && tasks.every(({base, dynamic}) => dynamic && base === '.');
	return firstTask.negative.flatMap(pattern => {
		if (otherTasks.some(({negative}) => !negative.includes(pattern))) {
			return [];
		}

		// Fast-glob can add a recursive prefix for basename matching. Reuse only its root-level match.
		const isSubtree = globstar && pattern.endsWith('/**');
		const exclusion = !isSubtree && globstar ? pattern.replace(/^\*\*\//u, '') : pattern;
		const directory = isSubtree ? exclusion.slice(0, -3) : exclusion;
		if (!directory
			|| hasRelativePathSteps(directory)
			|| fastGlob.posix.escapePath(directory) !== directory
			|| escapeLiteralPatternText(directory) !== directory || (nodePath.isAbsolute(directory) ? isOutsideCwd(directory) : !relativeResults)) {
			return [];
		}

		return isSubtree || canPruneBareDirectory ? [exclusion] : [];
	});
};

// Bounded discovery compares paths by their resolved spelling. Use the native realpath to recover the on-disk case when the adapter does not supply realpathSync.
// The discovery walk can retain the caller's spelling of cwd. Use the on-disk case for cwd when setting deep.
const getIgnoreFileScope = (resultDirectories, searchPatterns, {cwd: requestedCwd, deep, fs: fsImplementation}, cwd) => {
	const resolutionFileSystem = fsImplementation?.realpathSync ? fsImplementation : {realpathSync: fs.realpathSync.native};
	const fromResolvedCwd = directory => requestedCwd === cwd || getRelativeDirectoryDepth(requestedCwd, directory) < 0 ? directory : nodePath.resolve(cwd, nodePath.relative(requestedCwd, directory));

	// Ignore-file patterns can have their own bases, including ones outside the cwd.
	const searchDirectories = new Set(searchPatterns
		.flatMap(pattern => fastGlob.generateTasks(pattern))
		.filter(task => task.dynamic)
		.map(task => fromResolvedCwd(nodePath.resolve(cwd, unescapePath(task.base)))));
	const dynamicDepth = Math.max(0, Math.ceil(deep) - 1);
	const depthsByDirectory = new Map();
	const addDirectory = (directory, depth) => {
		depthsByDirectory.set(directory, Math.max(depthsByDirectory.get(directory) ?? 0, depth));
	};

	for (const {path: directory, dynamic} of resultDirectories) {
		addDirectory(fromResolvedCwd(directory), dynamic ? dynamicDepth : 0);
	}

	// A pattern can use a different spelling of the same tree through a symbolic link or on a case-insensitive filesystem.
	const baseDepths = [...depthsByDirectory];
	for (const [directory, depth] of baseDepths) {
		addDirectory(resolveCwd(directory, resolutionFileSystem), depth);
	}

	let maximumDepth = 0;
	for (const base of searchDirectories) {
		const resolvedBase = resolveCwd(base, resolutionFileSystem);
		for (const [directory, depth] of depthsByDirectory) {
			maximumDepth = Math.max(maximumDepth, depth + Math.max(getRelativeDirectoryDepth(base, directory), getRelativeDirectoryDepth(resolvedBase, directory)));
		}
	}

	return {
		depth: maximumDepth,
		// The walker has one depth limit. Only read files in a result base, its reachable descendants, or its ancestors.
		includesDirectory(candidate) {
			for (const [directory, depth] of depthsByDirectory) {
				const distance = getRelativeDirectoryDepth(directory, candidate);
				if (distance !== -Infinity && distance <= depth) {
					return true;
				}
			}

			return false;
		},
	};
};

// Literal relative segments and single-segment wildcards give a fixed bound for the directories that can contain results.
const getMaximumIgnoreFileDepth = tasks => {
	let depth = 0;
	for (const {patterns} of tasks) {
		for (const pattern of patterns) {
			const segments = pattern.split('/');
			if (pattern.startsWith('/') || segments.includes('..') || /[():[\\\]{}]|\*\*/u.test(pattern)) {
				return undefined;
			}

			depth = Math.max(depth, segments.length - 1);
		}
	}

	return depth;
};

// Each pattern must start with a literal directory. Keep full discovery for compound syntax and paths that can step outside those branches.
const getBranchDiscoveryScope = tasks => {
	const branches = new Set();
	for (const {patterns} of tasks) {
		for (const pattern of patterns) {
			const match = /^(?:\.\/)?(?<branch>[\w\-.]+)\/[\w*\-./?]+$/u.exec(pattern);
			if (!match || match.groups.branch === '.' || hasRelativePathSteps(pattern)) {
				return undefined;
			}

			branches.add(match.groups.branch.toLowerCase());
		}
	}

	if (branches.size === 0) {
		return undefined;
	}

	// Keep case variants. A repository with core.ignoreCase enabled can apply their rules to the same result paths.
	return cwd => ({
		mayReadDirectory(directory) {
			const relative = nodePath.relative(cwd, directory);
			return relative === '' || branches.has(relative.split(nodePath.sep, 1)[0].toLowerCase());
		},
	});
};

const getIgnoreFileSearch = (options, tasks) => {
	const patterns = getIgnoreFilesPatterns(options);
	if (patterns.length === 0 && !options.globalGitignore) {
		return undefined;
	}

	const cwd = nodePath.resolve(options.cwd ?? process.cwd());
	const hasDepthLimit = Number.isFinite(options.deep);
	const canInferScope = !hasDepthLimit && options.gitignore && !options.ignoreFiles && !options.baseNameMatch;
	const inferredDepth = canInferScope ? getMaximumIgnoreFileDepth(tasks) : undefined;
	const branchScope = canInferScope ? getBranchDiscoveryScope(tasks) : undefined;
	const hasExclusions = options.ignore.length > 0;
	const resultTasks = hasDepthLimit || hasExclusions
		? tasks.flatMap(task => fastGlob.generateTasks(task.patterns, task.options))
		: [];
	const exclusions = hasExclusions ? getDiscoveryExclusions(resultTasks, cwd, options) : [];
	const resultDirectories = hasDepthLimit ? getResultDirectories(resultTasks, cwd) : [];

	return {
		patterns,
		// Read parent .gitignore files for any truthy value of the gitignore option, the same as local files.
		includeParentIgnoreFiles: Boolean(options.gitignore),
		getDiscoveryScope: hasDepthLimit ? resolvedCwd => getIgnoreFileScope(resultDirectories, patterns, {...options, cwd}, resolvedCwd) : branchScope,
		options: {
			...options,
			deep: inferredDepth ?? options.deep,
			ignore: convertIgnorePatternsForIgnoreFileSearch(exclusions, patterns),
		},
	};
};

/**
Read ignore files and return the filter predicate.

The predicate handles every rule, including negations, and is the authoritative filter applied to fast-glob's results. Rules that provably cannot be affected by negations are additionally translated into fast-glob `ignore` patterns, so whole ignored directories are skipped during traversal; see `buildPrunePatternsAndGuards`. Case-insensitive globs use the predicate to prune directories directly.

@param {import('./index.js').GlobbyOptions} options - The search settings.
@param {import('./index.js').GlobTask[]} tasks - The result searches that determine the ignore discovery scope.
@returns {Promise<{pruneIgnorePatterns: string[], directoryPredicate?: false | ((directory: string) => boolean), filter?: (path: string, entry: string | object) => boolean | Promise<boolean>}>} The rules for pruning directories and filtering matches.
*/
const getIgnoreFilter = async (options, tasks) => {
	const search = getIgnoreFileSearch(options, tasks);
	if (!search) {
		return {
			pruneIgnorePatterns: [],
			filter: undefined,
		};
	}

	// Read ignore files once and get both patterns and predicate.
	const ignoreResult = await getIgnorePatternsAndPredicate(search.patterns, search.options, search.includeParentIgnoreFiles, search.getDiscoveryScope);

	return buildIgnoreFilterResult({
		options,
		cwd: options.cwd ?? process.cwd(),
		ignoreResult,
		createFilter: createFilterFunctionAsync,
	});
};

/**
Read ignore files and return the filter predicate (sync version).

@param {import('./index.js').GlobbyOptions} options - The search settings.
@param {import('./index.js').GlobTask[]} tasks - The result searches that determine the ignore discovery scope.
@returns {{pruneIgnorePatterns: string[], directoryPredicate?: false | ((directory: string) => boolean), filter: (path: string, entry: string | object) => boolean}} The rules for pruning directories and filtering matches.
*/
const getIgnoreFilterSync = (options, tasks) => {
	const search = getIgnoreFileSearch(options, tasks);
	if (!search) {
		return {
			pruneIgnorePatterns: [],
			filter: createFilterFunction(false, options.fs),
		};
	}

	// Read ignore files once and get both patterns and predicate.
	const ignoreResult = getIgnorePatternsAndPredicateSync(search.patterns, search.options, search.includeParentIgnoreFiles, search.getDiscoveryScope);

	return buildIgnoreFilterResult({
		options,
		cwd: options.cwd ?? process.cwd(),
		ignoreResult,
		createFilter: createFilterFunction,
	});
};

const assertGlobalGitignoreSyncSupport = options => {
	if (options.globalGitignore && options.fs && !options.fs.statSync) {
		throw new Error('The `globalGitignore` option in `globbySync()` requires `fs.statSync` when a custom `fs` is provided.');
	}
};

const globalGitignoreAsyncStatErrorMessage = 'The `globalGitignore` option in `globby()` and `globbyStream()` requires `fs.promises.stat`, `fs.stat`, or `fs.statSync` when a custom `fs` is provided.';

const assertGlobalGitignoreAsyncSupport = options => {
	if (!options.globalGitignore || !options.fs) {
		return;
	}

	if (!options.fs.promises?.stat && !options.fs.stat && !options.fs.statSync) {
		throw new Error(globalGitignoreAsyncStatErrorMessage);
	}
};

const isMarkedDirectory = fastGlobResult => (fastGlobResult.path ?? fastGlobResult).endsWith('/');

// Filters receive the normalized absolute path already used for deduplication.
const createFilterFunctionAsync = (isIgnored, fsImplementation, directoryCheck) => {
	if (!isIgnored) {
		return undefined;
	}

	if (!directoryCheck) {
		return absolutePath => !isIgnored(absolutePath);
	}

	// A symbolic link is not a directory to Git, whatever it points at, so the entry itself is asked about with `lstat`: `stat` follows the link, and a rule that ends in a separator then named a link it says nothing about.
	// A stat-only adapter can describe an ordinary entry that differs from the one on disk.
	const lstatMethod = getAsyncLstatMethod(fsImplementation);

	return async (absolutePath, fastGlobResult) => {
		// A directory is asked about with the separator that says it is one. That is the only form a rule naming a directory matches, and the only form a negation that re-includes one matches; every rule that names no directory matches it too, so asking the bare form as well said nothing more and dropped a directory that a negation had put back.
		// The selected cwd is already a directory even when it was reached through a symbolic link.
		// Fast-glob also marks links to directories when it follows them, so a marked entry still needs lstat.
		const couldBeDirectory = !directoryCheck.useDirectoryMarks || isMarkedDirectory(fastGlobResult);
		const isDirectoryEntry = absolutePath === directoryCheck.cwd || (couldBeDirectory && await isDirectory(absolutePath, lstatMethod));
		return !isIgnored(isDirectoryEntry ? `${absolutePath}${nodePath.sep}` : absolutePath);
	};
};

// Two spellings of one path are one result: `b/` and `b`, or `b/./top.js` and `b/top.js`, name the same thing, and handing back both is not what merging several searches into one list means. A path comes back normalized, so that the same file reads the same way whichever search found it first.
//
// The separators stay forward slashes, as fast-glob spells them, which the platform's own `normalize` turns into backslashes on Windows. A leading pair of slashes is kept, as on Windows it opens a UNC path, `//server/share`, which the POSIX `normalize` would fold into one.
//
// The absolute form is spelled from the relative one here rather than asked of the search, which makes one by resolving the two and then unixifying the result, and unixifying turns every backslash in a name into a separator: a file in a directory called `a\b` came back as one in `a/b`, a path that is not there. The separators still go the way the rest of a result reads, so a path spells the same whichever search found it, which is what `path.resolve` alone would not do on Windows. Resolving before deduplication also makes relative and absolute searches for the same file share a key.
const resultPath = (fastGlobResult, cwd) => {
	const rawPath = fastGlobResult.path ?? fastGlobResult;
	const normalized = nodePath.posix.normalize(rawPath);
	const value = rawPath.startsWith('//') && !rawPath.startsWith('///') ? `/${normalized}` : normalized;

	// A directory can arrive with a trailing separator or without one. Keep a separator when removing it would make an absolute path relative.
	const withoutTrailingSeparator = value.endsWith('/') ? value.slice(0, -1) : value;
	const path = nodePath.isAbsolute(value) && !nodePath.isAbsolute(withoutTrailingSeparator) ? value : withoutTrailingSeparator;
	return cwd ? toPosixPath(nodePath.resolve(cwd, path)) : path;
};

// One file is one result however a search spelled it. A relative pattern and an absolute one for the same file arrive from two searches when a negation sits between them, and the key the two spellings share is the absolute path. What the caller reads is still the spelling of the search that found it first.
//
// A relative path only needs the directory the search starts from in front of it, which is the whole of the work for the path a search usually reports: `resultPath` has already removed every `.` and `..` segment a normalization can resolve, apart from the `..` a pattern that steps out of the cwd leaves at the front, which `join` resolves against the base. A filesystem root already ends in the separator the join would add.
const resultKey = (path, base) => {
	if (nodePath.isAbsolute(path)) {
		return nodePath.sep === '/' && path.startsWith('//') ? path.slice(1) : path;
	}

	return path === '.' || path.startsWith('..') ? nodePath.posix.join(base, path) : `${base}${base.endsWith('/') ? '' : '/'}${path}`;
};

// The entry is the shape the caller asked for, but the path in it is a path, so it reads the same way the string form does. Left as it arrived, `markDirectories` spelled a directory one way here and another way there, and whichever search found a file first decided how it was spelled.
//
// A trailing separator is what `markDirectories` asks for, and the only thing that tells a directory apart in the string form, so it is put back then. fast-glob marks every directory it returns, so a directory still reads the same way whichever search found it.
//
// The path is read once by the caller, which has it already for the filter and for the dedupe, and normalized again here otherwise: two readings of every path in the results, and normalizing a path is most of what the filter costs on a search that returns many.
const resultValue = (fastGlobResult, markDirectories, path) => {
	const value = markDirectories && !path.endsWith('/') && isMarkedDirectory(fastGlobResult) ? `${path}/` : path;
	return typeof fastGlobResult === 'string' ? value : {...fastGlobResult, path: value};
};

// A `cwd` of `undefined` says the results are the paths the search found, which is what the caller asked for. The search is handed relative paths either way, and the absolute form is spelled from them where the caller wants one, against the directory the search starts from.
const searchAskedForRelativePaths = options => (options.absolute ? {...options, absolute: false} : options);
// The directory the search starts from, both as the caller spelled it and resolved, which is what a relative result is keyed by.
const resultPathOptions = options => {
	const cwd = options.cwd ?? process.cwd();
	return {cwd, absolute: Boolean(options.absolute), base: toPosixPath(nodePath.resolve(cwd))};
};

const createFilterFunction = (isIgnored, fsImplementation, directoryCheck) => {
	const seen = new Set();
	// See `createFilterFunctionAsync` for why the entry is asked about with `lstat`.
	const lstatMethod = directoryCheck ? getLstatSyncMethod(fsImplementation) : undefined;

	return (pathKey, fastGlobResult) => {
		if (seen.has(pathKey)) {
			return false;
		}

		seen.add(pathKey);

		// Nothing to ask, so no directory lookup or matcher call is needed. A search with no ignore file answers every result from the dedupe alone, and a repository of any size pays for this once per file it returns.
		if (isIgnored) {
			// See `createFilterFunctionAsync` for why a directory is asked about with a separator and the bare form is not asked as well.
			const couldBeDirectory = directoryCheck && (!directoryCheck.useDirectoryMarks || isMarkedDirectory(fastGlobResult));
			const isDirectoryEntry = directoryCheck && (pathKey === directoryCheck.cwd || (couldBeDirectory && isDirectorySync(pathKey, lstatMethod)));
			const pathToAsk = isDirectoryEntry ? `${pathKey}${nodePath.sep}` : pathKey;
			if (isIgnored(pathToAsk)) {
				return false;
			}
		}

		return true;
	};
};

const unionFastGlobResults = (results, filter, markDirectories, {cwd, absolute, base}) => {
	const kept = [];

	for (const fastGlobResult of results.flat()) {
		const path = resultPath(fastGlobResult, absolute ? cwd : undefined);
		if (filter(resultKey(path, base), fastGlobResult)) {
			kept.push(resultValue(fastGlobResult, markDirectories, path));
		}
	}

	return kept;
};

const unionFastGlobResultsAsync = async (results, filter, markDirectories, {cwd, absolute, base}) => {
	if (!filter) {
		return unionFastGlobResults(results, createFilterFunction(false), markDirectories, {cwd, absolute, base});
	}

	const seen = new Set();
	const entries = [];

	for (const fastGlobResult of results.flat()) {
		const path = resultPath(fastGlobResult, absolute ? cwd : undefined);
		const pathKey = resultKey(path, base);
		if (seen.has(pathKey)) {
			continue;
		}

		seen.add(pathKey);
		entries.push({fastGlobResult, path, pathKey});
	}

	const matches = await Promise.all(entries.map(async ({fastGlobResult, path, pathKey}) => await filter(pathKey, fastGlobResult) ? resultValue(fastGlobResult, markDirectories, path) : undefined));

	return matches.filter(result => result !== undefined);
};

const convertNegativePatterns = (patterns, options) => {
	// If all patterns are negative and expandNegationOnlyPatterns is enabled (default), prepend a positive catch-all pattern to make negation-only patterns work intuitively (e.g., '!*.json' matches all files except JSON)
	if (patterns.length > 0 && patterns.every(pattern => isNegativeGlob(pattern))) {
		if (options.expandNegationOnlyPatterns === false) {
			return [];
		}

		patterns = ['**/*', ...patterns];
	}

	const positiveAbsolutePathPrefixes = [];
	let hasRelativePositivePattern = false;
	const normalizedPatterns = [];

	for (const pattern of patterns) {
		if (isNegativeGlob(pattern)) {
			// A sign with an empty body names nothing to exclude. A body naming the current or parent directory is still a path, so it stays: either can be an explicit result, and directory expansion excludes their contents too.
			//
			// The check reads the body after normalization: a root-anchored `/` becomes empty, and handing that to directory expansion would exclude every path instead of nothing. A name made of dots, such as `...`, stays a name like any other.
			let body = normalizeNegativePattern(pattern.slice(1), positiveAbsolutePathPrefixes, hasRelativePositivePattern);
			const name = nodePath.posix.normalize(body).replace(/(?<!\/)\/+$/u, '');
			if (body === '' || name === '') {
				continue;
			}

			// Keep these directory exclusions anchored to the cwd when a positive pattern searches above it. An expansion of `.` to `**` would otherwise have no path prefix to match the parent search's results against.
			if (name === '.' || name === '..') {
				const directoryPath = normalizePathForDirectoryGlob(body, options.cwd ?? process.cwd());
				if (directoryPath !== undefined) {
					body = fastGlob.convertPathToPattern(directoryPath);
				}
			}

			normalizedPatterns.push(`!${body}`);

			continue;
		}

		normalizedPatterns.push(pattern);

		const staticAbsolutePathPrefix = getStaticAbsolutePathPrefix(pattern);
		if (staticAbsolutePathPrefix === undefined) {
			hasRelativePositivePattern = true;
			continue;
		}

		positiveAbsolutePathPrefixes.push(staticAbsolutePathPrefix);
	}

	const tasks = [];
	let startIndex = 0;

	for (const [index, pattern] of normalizedPatterns.entries()) {
		if (!isNegativeGlob(pattern)) {
			continue;
		}

		const ignorePattern = pattern.slice(1);

		for (const task of tasks) {
			task.options.ignore.push(ignorePattern);
		}

		if (index !== startIndex) {
			tasks.push({
				patterns: normalizedPatterns.slice(startIndex, index),
				options: {
					...options,
					ignore: [
						...options.ignore,
						ignorePattern,
					],
				},
			});
		}

		startIndex = index + 1;
	}

	if (startIndex < normalizedPatterns.length) {
		tasks.push({patterns: normalizedPatterns.slice(startIndex), options});
	}

	return tasks;
};

// Prune patterns are appended after directory expansion and the parent-directory adjustment on purpose: they are already glob-shaped, and rebasing them onto a `../` prefix would let them ignore paths outside the scope of the ignore files they came from.
const appendPruneIgnorePatterns = (tasks, pruneIgnorePatterns) => pruneIgnorePatterns.length === 0
	? tasks
	: tasks.map(task => {
		let patterns = pruneIgnorePatterns;
		// Relative prunes can match parts of an absolute path outside the ignore rule's scope. Anchor them to the cwd before passing them to an absolute search.
		if (hasAbsolutePattern(task)) {
			const cwd = toPosixPath(nodePath.resolve(task.options.cwd ?? process.cwd()));
			// Keep the final filter authoritative when the cwd contains characters fast-glob cannot reliably quote.
			if (cwd.includes('\\') || escapeLiteralPatternText(cwd) !== cwd) {
				return task;
			}

			const prefix = fastGlob.convertPathToPattern(cwd).replace(/\/?$/u, '/');
			patterns = pruneIgnorePatterns.map(pattern => prefix + pattern);
		}

		return {
			patterns: task.patterns,
			options: {
				...task.options,
				ignore: [...task.options.ignore, ...patterns],
			},
		};
	});

const prepareResultTasks = (tasks, {pruneIgnorePatterns, directoryPredicate, markDirectoriesForFilter}) => {
	// Keep the marks for filtering. The result formatter still uses the caller's markDirectories option.
	if (markDirectoriesForFilter) {
		tasks = tasks.map(task => ({...task, options: {...task.options, markDirectories: true}}));
	}

	if (!directoryPredicate) {
		return appendPruneIgnorePatterns(tasks, pruneIgnorePatterns);
	}

	// Fast-glob uses the glob's case setting for ignore patterns too. Ask the Git matcher before reading each directory to preserve the case setting of its rules.
	return tasks.map(({patterns, options}) => {
		const cwd = nodePath.resolve(options.cwd ?? process.cwd());
		// Inside cwd, descendants inherit rules through the same path spelling. Outside cwd, the matcher can resolve a link to a different subtree for each result.
		const canReadDirectory = directory => getRelativeDirectoryDepth(cwd, directory) < 0 || !directoryPredicate(directory + nodePath.sep);
		return {
			patterns,
			options: {...options, fs: filterDirectoryReads(options.fs, canReadDirectory)},
		};
	});
};

// The value is a flag, a list of file names, or an object carrying those two lists. A string is none of those, and spreading one into the object turned it into indexed characters, which name neither a file nor an extension, so the directory expanded to everything below it. An empty name is no name at all: one in a list of extensions spelled the pattern `dir/**/.`, which matches nothing.
const normalizeExpandDirectoriesOption = options => {
	if (Array.isArray(options)) {
		options = {files: options};
	} else if (options !== true && (typeof options !== 'object' || options === null)) {
		throw new TypeError('The `expandDirectories` option must be a boolean, an array of file names, or an object with `files` and `extensions`');
	}

	for (const name of ['files', 'extensions']) {
		const names = options[name];
		if (names === undefined) {
			continue;
		}

		if (!Array.isArray(names)) {
			throw new TypeError(`The \`expandDirectories.${name}\` option must be an array of strings`);
		}

		assertStringArray(names, `The \`expandDirectories.${name}\` option`);
	}

	return options;
};

// Only `false` turns the expansion off: any other value is validated below, so one that the option does not take is named rather than read as `false`, which quietly changed the search.
const getDirectoryToGlobOptions = ({cwd, expandDirectories, fs: fsImplementation, followSymbolicLinks, globstar}) => {
	if (expandDirectories === false) {
		return undefined;
	}

	const options = {
		cwd,
		fs: fsImplementation,
		followSymbolicLinks,
		globstar,
	};
	return {
		patterns: {...normalizeExpandDirectoriesOption(expandDirectories), ...options},
		// The result search can start at an explicitly named link even when it doesn't follow links it encounters while walking.
		ignore: {...options, expandExcludedLinks: true},
	};
};

const finalizeTask = (options, patterns, ignore = options.ignore) => ({
	patterns,
	// Adjust ignore patterns for parent directory references.
	options: {...options, ignore: adjustIgnorePatternsForParentDirectories(patterns, ignore)},
});

// With expansion enabled, an exclusion naming a directory must also name its contents when a search starts inside it. With expansion disabled, fast-glob receives the caller's exclusions without widening them.
const generateTasks = async (patterns, options) => {
	const tasks = convertNegativePatterns(patterns, options);
	const expansion = getDirectoryToGlobOptions(options);
	const searchFileSystem = toAsyncSearchFileSystem(options.fs);

	return Promise.all(tasks.map(async task => {
		const taskOptions = {...task.options, fs: searchFileSystem};
		if (!expansion) {
			return finalizeTask(taskOptions, task.patterns);
		}

		const [expandedPatterns, ignore] = await Promise.all([
			directoryToGlob(task.patterns, expansion.patterns),
			directoryToGlob(task.options.ignore, expansion.ignore),
		]);
		return finalizeTask(taskOptions, expandedPatterns, ignore);
	}));
};

const generateTasksSync = (patterns, options) => {
	const tasks = convertNegativePatterns(patterns, options);
	const expansion = getDirectoryToGlobOptions(options);
	const searchFileSystem = toSyncSearchFileSystem(options.fs);

	return tasks.map(task => {
		const taskOptions = {...task.options, fs: searchFileSystem};
		if (!expansion) {
			return finalizeTask(taskOptions, task.patterns);
		}

		return finalizeTask(
			taskOptions,
			directoryToGlobSync(task.patterns, expansion.patterns),
			directoryToGlobSync(task.options.ignore, expansion.ignore),
		);
	});
};

const prepareSearch = async (patterns, options) => {
	const tasks = await generateTasks(patterns, searchAskedForRelativePaths(options));
	// Read .gitignore files once, using the expanded tasks to determine the search depth.
	const ignoreFilter = await getIgnoreFilter(options, tasks);
	// Prepare the traversal so fast-glob skips ignored directories.
	return {tasks: prepareResultTasks(tasks, ignoreFilter), filter: ignoreFilter.filter};
};

export const globby = normalizeArguments(async (patterns, options) => {
	assertGlobalGitignoreAsyncSupport(options);

	const {tasks, filter} = await prepareSearch(patterns, options);
	const results = await Promise.all(tasks.map(task => fastGlob(task.patterns, task.options)));
	return unionFastGlobResultsAsync(results, filter, options.markDirectories, resultPathOptions(options));
});

export const globbySync = normalizeArgumentsSync((patterns, options) => {
	assertGlobalGitignoreSyncSupport(options);

	const tasks = generateTasksSync(patterns, searchAskedForRelativePaths(options));
	// Read .gitignore files once, using the expanded tasks to determine the search depth.
	const ignoreFilter = getIgnoreFilterSync(options, tasks);

	// Prepare the traversal so fast-glob skips ignored directories.
	const results = prepareResultTasks(tasks, ignoreFilter).map(task => fastGlob.sync(task.patterns, task.options));
	return unionFastGlobResults(results, ignoreFilter.filter, options.markDirectories, resultPathOptions(options));
});

export const globbyStream = (patterns, options) => {
	patterns = toPatternsArray(patterns);
	options = normalizeOptions(options);
	const {cwd: requestedCwd, fs: fsImplementation} = options;
	const isChecksCwdAsynchronously = typeof fsImplementation?.promises?.stat === 'function' || typeof fsImplementation?.stat === 'function';
	if (!isChecksCwdAsynchronously) {
		checkCwdOption(requestedCwd, fsImplementation);
	}

	assertGlobalGitignoreAsyncSupport(options);

	const seen = new Set();
	const stream = Readable.from((async function * () {
		if (isChecksCwdAsynchronously) {
			await checkCwdOptionAsync(requestedCwd, fsImplementation);
		}

		const {tasks, filter} = await prepareSearch(patterns, options);

		if (tasks.length === 0) {
			return;
		}

		const streams = tasks.map(task => fastGlob.stream(task.patterns, task.options));

		const {cwd, absolute, base} = resultPathOptions(options);

		for await (const fastGlobResult of mergeStreams(streams)) {
			const path = resultPath(fastGlobResult, absolute ? cwd : undefined);
			const pathKey = resultKey(path, base);
			if (seen.has(pathKey)) {
				continue;
			}

			seen.add(pathKey);
			if (!filter || await filter(pathKey, fastGlobResult)) {
				yield resultValue(fastGlobResult, options.markDirectories, path);
			}
		}
	})());

	// Returning a web stream will require revisiting once Readable.toWeb integration is viable. return Readable.toWeb(stream);

	return stream;
};

export const isDynamicPattern = normalizeArgumentsSync((patterns, options) => patterns.some(pattern => fastGlob.isDynamicPattern(pattern, options) || (
	options.braceExpansion !== false && pattern.includes('{') && expandBraces(pattern).some(alternative => alternative !== pattern)
)));

export const generateGlobTasks = normalizeArguments(generateTasks);
export const generateGlobTasksSync = normalizeArgumentsSync(generateTasksSync);

export {
	isGitIgnored,
	isGitIgnoredSync,
	isIgnoredByIgnoreFiles,
	isIgnoredByIgnoreFilesSync,
} from './ignore.js';

export const {convertPathToPattern} = fastGlob;
