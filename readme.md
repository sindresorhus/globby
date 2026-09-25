# globby

> User-friendly glob matching

Based on [`fast-glob`](https://github.com/mrmlnc/fast-glob) but adds a bunch of useful features.

## Features

- Promise API
- Multiple patterns
- Negated patterns: `['foo*', '!foobar']`
- Negation-only patterns: `['!foobar']` → matches all files except `foobar`
- Expands directories: `foo` → `foo/**/*`
- Supports `.gitignore` and similar ignore config files
- Supports `URL` as `cwd`

## Install

```sh
npm install globby
```

## Usage

```text
├── unicorn
├── cake
└── rainbow
```

```js
import {globby} from 'globby';

const paths = await globby(['*', '!cake']);

console.log(paths.sort());
//=> ['rainbow', 'unicorn']
```

## API

Note that glob patterns can only contain forward-slashes, not backward-slashes, so if you want to construct a glob pattern from path components, you need to use `path.posix.join()` instead of `path.join()`.

**Windows:** Patterns with backslashes will silently fail. Use `path.posix.join()` or [`convertPathToPattern()`](#convertpathtopatternpath).

A `fast-glob` limitation can make unprefixed bases named `constructor`, `toString`, or `__proto__` throw. Use an explicit glob with a leading `./`, such as `./constructor/*.js`, or set `cwd` to that directory and use `*.js`.

### globby(patterns, options?)

Returns a `Promise<string[]>` of matching paths. With `objectMode: true` or `stats: true`, returns entry objects instead of strings.

#### patterns

Type: `string | string[]`

See supported `minimatch` [patterns](https://github.com/isaacs/minimatch#usage).

#### options

Type: `object`

See the [`fast-glob` options](https://github.com/mrmlnc/fast-glob#options-3) in addition to the ones below.

Results are always unique and come back as a normalized path: globby merges several searches into one list, so `unique: false` has no effect, and two spellings of one path, such as `b/` and `b`, are one result.

##### ignore

Type: `string | readonly string[]`\
Default: `[]`

Glob patterns to exclude from the results. Accepts a string or an array, including a `readonly` array. The array is not modified.

Negated patterns such as `!keep.js` have no effect. Use the `patterns` argument for ordered inclusions and exclusions.

For the predicate functions, this option excludes ignore files from the search instead.

```js
import {globby} from 'globby';

await globby('**/*', {ignore: '**/*.test.js'});
```

##### expandDirectories

Type: `boolean | string[] | object`\
Default: `true`

If set to `true`, `globby` will automatically glob directories for you. A pattern ending in `**/name` is also expanded when `name` has no glob syntax and either starts with a dot or has no file extension. If you define an `Array`, it will only glob files that match the patterns inside the `Array`. You can also define an `object` with `files` and `extensions` like below:

```js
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

Set this option to `false` to disable automatic expansion of both positive patterns and exclusions. Set `onlyFiles: false` to include matched directories.

An escaped directory pattern from `convertPathToPattern()` can omit the directory itself from results even with `onlyFiles: false` or `onlyDirectories: true`, due to a `fast-glob` limitation. Directory contents are still searched. To include the directory itself, use a glob from its parent, such as `**/*`.

For Windows device paths starting with `//?/`, append an explicit glob such as `/**` after conversion to search their contents. Automatic directory expansion for these paths is best effort.

For literal paths containing glob characters and parent (`..`) segments, use `convertPathToPattern()` even when `braceExpansion` or `extglob` is disabled.

##### gitignore

Type: `boolean`\
Default: `false`

Respect ignore patterns in `.gitignore` files that apply to the globbed files.

When enabled, globby searches for `.gitignore` files from the current working directory downward, and if a Git repository is detected (by finding a `.git` directory, or the `.git` file a worktree or a submodule uses), it also respects `.gitignore` files in parent directories up to the repository root. This matches Git's actual behavior where patterns from parent `.gitignore` files apply to subdirectories. A rule from a parent directory can exclude the working directory itself when it appears in the results.

Gitignore patterns take priority over user patterns, matching Git's behavior. To include gitignored files, set this to `false`.

Case matching for `.gitignore` and global Git ignore rules follows `core.ignoreCase` in the repository's main Git config, including regular files loaded by `[include]` and `gitdir` or `gitdir/i` `[includeIf]` sections. On a case-insensitive filesystem with `core.ignoreCase=false`, use the on-disk case in literal paths. Write repository-level `gitdir` conditions using the Git directory discovered from the resolved working tree. A condition written through a symbolic link to the working tree can be missed. Git ignore rules are case-insensitive when the repository config is unavailable. Custom `ignoreFiles` rules are always case-insensitive. Case folding applies to ASCII characters, as in Git.

The `ignore` option applies to the results only. A pattern that could name an ignore file, such as `'**/.gitignore'`, is not used when searching for the ignore files, so it hides them from the results without disabling this option.

Ignore-file discovery may read rules in directories that a result exclusion skips. For simple, fixed-depth relative result patterns, Globby can limit `.gitignore` discovery to the depth of the deepest possible result's parent directory. With `globstar: false`, discovery still uses recursive patterns. When setting a finite `deep`, use the on-disk case for `cwd`.

Rules are read the way Git reads them, bracket expressions included: a `]` as the first character, as in `[]]`, escapes, ranges, negation, and every named class Git reads, such as `[[:alpha:]]` and `[[:space:]]`. A class Git does not read, such as `[[:ascii:]]`, names nothing, as it does in Git, and so does a rule whose bracket expression is never closed.

`?` and bracket expressions match one UTF-8 byte, as in Git. For example, `??` matches `é`, which takes two bytes.

**Performance:** Globby reads `.gitignore` files before globbing. It gives fast-glob patterns to skip the contents of directories it can prove are ignored, such as large `node_modules` or build outputs. For absolute searches, Globby anchors those patterns to `cwd` when it can quote the path. For case-insensitive globs, Globby checks directories inside `cwd` with the Git ignore matcher before reading them. This holds even when negation patterns (like `!important.log`) or parent `.gitignore` files are present: only the rules that provably cannot be re-included by a negation are used to skip directories, while the final filtering still applies every rule. A pattern that ends in a wildcard cannot tell the search that what it matches is a directory, so it skips the contents rather than the whole tree. To read fewer ignore files, use `ignoreFiles: '.gitignore'` to target only the root ignore file. An ignore file inside a `node_modules` below the cwd is not read, by this option or by `ignoreFiles`, since that directory is almost always ignored itself and walking it would make the search much slower.

##### globalGitignore

Type: `boolean`\
Default: `false`

Respect ignore patterns in the global gitignore file configured via `git config core.excludesfile`.

Values from `[include]` and `gitdir` or `gitdir/i` `[includeIf]` sections inside those user-level config files are also respected.

Patterns in the global gitignore are treated as root-level patterns, matching Git's own behavior.

The global ignore file is read as if it were at the top of the repository, with lower precedence than the repository's own ignore files. A local negation can re-include a file, such as `!keep.log` beside a global `*.log`, or a directory, such as `!build/` beside a global `build/`. Re-including a directory allows its contents to be matched against the remaining rules; a file cannot be re-included while its parent directory remains excluded.

A relative `core.excludesFile` is read from the top of the working tree, which is the directory the search starts in where there is no repository, which is where Git resolves it. Globby looks up `core.excludesFile` only in the user-level Git config (`GIT_CONFIG_GLOBAL`, `$XDG_CONFIG_HOME/git/config`, and `~/.gitconfig`). When `core.excludesfile` is unset, it falls back to Git's default user-level ignore file at `$XDG_CONFIG_HOME/git/ignore` or `~/.config/git/ignore`. Other `includeIf` predicates such as `onbranch:` are intentionally not supported. A `~user/` path, which names the home directory of another user, is not supported either.

##### ignoreFiles

Type: `string | string[]`\
Default: `undefined`

Glob patterns to look for ignore files, which are then used to ignore globbed files.

This is a more generic form of the `gitignore` option, allowing you to find ignore files with a [compatible syntax](http://git-scm.com/docs/gitignore). For instance, this works with Babel's `.babelignore`, Prettier's `.prettierignore`, or ESLint's `.eslintignore` files.

The `ignore` option applies to the results only, as with the [`gitignore`](#gitignore) option.

Custom ignore file searches follow `followSymbolicLinks`. Patterns whose last component is `.gitignore` skip symbolic links, as Git does.

**Performance tip:** Using a specific path like `'.gitignore'` is much faster than recursive patterns.

##### expandNegationOnlyPatterns

Type: `boolean`\
Default: `true`

When only negation patterns are provided (e.g., `['!*.json']`), automatically prepend a catch-all pattern (`**/*`) to match all files before applying negations.

Set to `false` to return an empty array when only negation patterns are provided. This can be useful when patterns are user-controlled, to avoid unexpectedly matching all files.

```js
import {globby} from 'globby';

// Default behavior: matches all files except .json
await globby(['!*.json']);
//=> ['file.txt', 'image.png', ...]

// Disable expansion: returns empty array
await globby(['!*.json'], {expandNegationOnlyPatterns: false});
//=> []
```

##### fs

Type: [`FileSystemAdapter`](https://github.com/mrmlnc/fast-glob#fs)\
Default: `undefined`

Custom file system implementation (useful for testing or virtual file systems).

Globby uses the custom file system for the methods it provides. It uses the real file system for the other methods. Async searches accept promise, callback, or synchronous methods for `stat`, `lstat`, and `readFile`. Directory iteration uses callback `readdir` in async searches and `readdirSync` in sync searches. Provide the corresponding `readFile` or `readFileSync` methods for ignore files in a virtual tree. With `globalGitignore`, async searches require `fs.promises.stat`, `fs.stat`, or `fs.statSync`, and `globbySync()` requires `fs.statSync`.

When an adapter provides `stat` without `lstat`, Globby uses native `lstat` to identify symbolic links and the adapter's `stat` for other entries.

Async ignore discovery can resolve `cwd` with `fs.promises.realpath`, `fs.realpath`, or `fs.realpathSync`. Resolving aliases for `gitdir:` conditions, bounded discovery, or predicate paths uses `fs.realpathSync`. For bounded discovery, return the canonical directory spelling from that method.

Ignore-file readers receive a string path and the `'utf8'` encoding and must provide the file contents as a string. For virtual repository config files, provide both read and stat methods for the search mode. When the adapter leaves file reads to Node.js, Globby uses the same native file descriptor to check and read the repository config, its includes, and the worktree's `commondir`.

A callback has to be called with `null` for no error rather than `undefined`, since the search compares the error against `null`.

### globbySync(patterns, options?)

Returns `string[]` of matching paths. With `objectMode: true` or `stats: true`, returns entry objects instead of strings.

### globbyStream(patterns, options?)

Returns a [`stream.Readable`](https://nodejs.org/api/stream.html#stream_readable_streams) of matching paths. With `objectMode: true` or `stats: true`, yields entry objects instead of strings.

For example, loop over glob matches in a [`for await...of` loop](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Statements/for-await...of) like this:

```js
import {globbyStream} from 'globby';

for await (const path of globbyStream('*.tmp')) {
	console.log(path);
}
```

### convertPathToPattern(path)

Converts a path to a pattern by escaping special glob characters like `()`, `[]`, `{}`. On Windows, also converts backslashes to forward slashes.

Use this when your literal paths contain characters with special meaning in globs.

When expanding a directory whose name starts with `!`, omit a leading `./` before conversion.

```js
import {globby, convertPathToPattern} from 'globby';

// ❌ Fails - parentheses are glob syntax
await globby('C:/Program Files (x86)/*.txt');
//=> []

// ✅ Works
const base = convertPathToPattern('C:/Program Files (x86)');
await globby(`${base}/*.txt`);
//=> ['C:/Program Files (x86)/file.txt']
```

[Learn more.](https://github.com/mrmlnc/fast-glob#convertpathtopatternpath)

### generateGlobTasks(patterns, options?)

Returns a `Promise<object[]>` in the format `{patterns: string[], options: Object}`, which can be passed as arguments to [`fast-glob`](https://github.com/mrmlnc/fast-glob). This is useful for other globbing-related packages.

The `gitignore`, `globalGitignore` and `ignoreFiles` options are not part of the tasks: they work by filtering the results, which a `fast-glob` search cannot express. Use [`globby()`](#globbypatterns-options) for those.

Note that the tasks are a snapshot of the file system: whether a pattern names a directory is decided while they are built, so running the same tasks again does not take a later change into consideration. Run this method again rather than holding on to the tasks.

### generateGlobTasksSync(patterns, options?)

Returns an `object[]` in the format `{patterns: string[], options: Object}`, which can be passed as arguments to [`fast-glob`](https://github.com/mrmlnc/fast-glob). This is useful for other globbing-related packages.

Takes the same arguments as `generateGlobTasks`.

### isDynamicPattern(patterns, options?)

Returns a `boolean` of whether there are any special glob characters in the `patterns`.

Note that the options affect the results.

This function is backed by [`fast-glob`](https://github.com/mrmlnc/fast-glob#isdynamicpatternpattern-options).

### isGitIgnored(options?)

Returns a `Promise<(path: URL | string) => boolean>` indicating whether a given path is ignored via a `.gitignore` file.

The `.gitignore` files above the `cwd` are read too, up to the repository root, the same as the `gitignore` option. Outside a repository only the files at or below the `cwd` are read.

A rule that ends in a separator names a directory, so a directory has to be asked about with one: `isIgnored('build')` is `false` where `isIgnored('build/')` is `true`. The glob functions work that out for themselves.

#### options

Type: `object`

##### cwd

Type: `URL | string`\
Default: `process.cwd()`

The current working directory in which to search.

##### suppressErrors

Type: `boolean`\
Default: `false`

Suppress errors when encountering directories or files without read permissions.

##### deep

Type: `number`\
Default: `Infinity`

Maximum depth to search for `.gitignore` files.

- `0` - Only search in the start directory
- `1` - Search in the start directory and one level of subdirectories
- `2` - Search in the start directory and two levels of subdirectories

The `.gitignore` files above the start directory are read either way, up to the repository root.

The glob functions count `deep` from the base of each search. For example, `globby('**/*', {deep: 1})` returns entries directly in the start directory. Ignore-file discovery reads far enough to apply rules to those entries. Leave `deep` out to search the whole tree.

##### ignore

Type: `string | string[]`\
Default: `[]`

Glob patterns to exclude from `.gitignore` file search.

Unlike the `ignore` option of [`globby()`](#options), which applies to the results only, this one excludes files from the search itself, so a pattern that names an ignore file stops that file from being read. A pattern relative to the `cwd` names the ignore files at or below it, so one above it is named with `../`, as in `../.gitignore`, or with an absolute path.

`.git` and `node_modules` are always excluded from the search below the cwd, so an ignore file inside them is not read. Git does read one in `node_modules`, but that directory is almost always ignored itself, and walking it would make the search much slower.

##### followSymbolicLinks

Type: `boolean`\
Default: `true`

Indicates whether to traverse descendants of symbolic link directories.

This applies to custom ignore files. Patterns whose last component is `.gitignore` skip symbolic links, as Git does.

##### concurrency

Type: `number`\
Default: `os.cpus().length`

Specifies the maximum number of concurrent requests from a reader to read directories.

##### throwErrorOnBrokenSymbolicLink

Type: `boolean`\
Default: `false`

Throw an error when symbolic link is broken if `true` or safely return `lstat` call if `false`.

This applies when a custom ignore file search follows symbolic links.

##### fs

Type: [`FileSystemAdapter`](https://github.com/mrmlnc/fast-glob#fs)\
Default: `undefined`

Custom file system implementation (useful for testing or virtual file systems).

The same method rules apply as for the glob functions. Provide the corresponding `readFile` or `readFileSync` methods for ignore files in a virtual tree. The returned predicate uses `fs.realpathSync` when it needs to resolve a path.

```js
import {isGitIgnored} from 'globby';

const isIgnored = await isGitIgnored();

console.log(isIgnored('some/file'));
```

```js
// Suppress errors when encountering unreadable directories
const isIgnored = await isGitIgnored({suppressErrors: true});
```

```js
// Limit search depth and exclude certain directories
const isIgnored = await isGitIgnored({
	deep: 2,
	ignore: ['**/node_modules/**', '**/dist/**']
});
```

### isGitIgnoredSync(options?)

Returns a `(path: URL | string) => boolean` indicating whether a given path is ignored via a `.gitignore` file.

See [`isGitIgnored`](#isgitignoredoptions) for options.


### isIgnoredByIgnoreFiles(patterns, options?)

Returns a `Promise<(path: URL | string) => boolean>` indicating whether a given path is ignored via the ignore files.

This is a more generic form of the `isGitIgnored` function, allowing you to find ignore files with a [compatible syntax](http://git-scm.com/docs/gitignore). For instance, this works with Babel's `.babelignore`, Prettier's `.prettierignore`, or ESLint's `.eslintignore` files.

Pass the `gitignore` option to also read the `.gitignore` files, at and below the `cwd` and above it up to the repository root, the way the `gitignore` option does for the glob functions.

#### patterns

Type: `string | string[]`

Glob patterns to look for ignore files.

#### options

Type: `object`

See [`isGitIgnored` options](#isgitignoredoptions) for all available options.

```js
import {isIgnoredByIgnoreFiles} from 'globby';

const isIgnored = await isIgnoredByIgnoreFiles("**/.gitignore");

console.log(isIgnored('some/file'));
```

```js
// Suppress errors when encountering unreadable directories
const isIgnored = await isIgnoredByIgnoreFiles("**/.eslintignore", {suppressErrors: true});
```

```js
// Limit search depth and concurrency
const isIgnored = await isIgnoredByIgnoreFiles("**/.prettierignore", {
	deep: 3,
	concurrency: 4
});
```

### isIgnoredByIgnoreFilesSync(patterns, options?)

Returns a `(path: URL | string) => boolean` indicating whether a given path is ignored via the ignore files.

This is a more generic form of the `isGitIgnoredSync` function, allowing you to find ignore files with a [compatible syntax](http://git-scm.com/docs/gitignore). For instance, this works with Babel's `.babelignore`, Prettier's `.prettierignore`, or ESLint's `.eslintignore` files.

See [`isIgnoredByIgnoreFiles`](#isignoredbyignorefilespatterns-options) for patterns and options.

```js
import {isIgnoredByIgnoreFilesSync} from 'globby';

const isIgnored = isIgnoredByIgnoreFilesSync("**/.gitignore");

console.log(isIgnored('some/file'));
```

## Globbing patterns

Just a quick overview.

- `*` matches any number of characters, but not `/`
- `?` matches a single character, but not `/`
- `**` matches any number of characters, including `/`, as long as it's the only thing in a path part
- `{}` allows for a comma-separated list of "or" expressions
- `!` at the beginning of a pattern will negate the match

### Negation patterns

Globby supports negation patterns to exclude files. There are two ways to use them:

**With positive patterns:**
```js
await globby(['src/**/*.js', '!src/**/*.test.js']);
// Matches all .js files except test files
```

**Negation-only patterns:**
```js
await globby(['!*.json', '!*.xml'], {cwd: 'config'});
// Matches all files in config/ except .json and .xml files
```

When using only negation patterns, globby implicitly prepends `**/*` to match all files, then applies the negations. This means `['!*.json', '!*.xml']` is equivalent to `['**/*', '!*.json', '!*.xml']`.

**Note:** The prepended `**/*` pattern respects the `dot` option. By default, dotfiles (files starting with `.`) are not matched unless you set `dot: true`.

[Various patterns and expected matches.](https://github.com/sindresorhus/multimatch/blob/main/test/test.js)

## Related

- [multimatch](https://github.com/sindresorhus/multimatch) - Match against a list instead of the filesystem
- [matcher](https://github.com/sindresorhus/matcher) - Simple wildcard matching
- [del](https://github.com/sindresorhus/del) - Delete files and directories
- [make-dir](https://github.com/sindresorhus/make-dir) - Make a directory and its parents if needed
