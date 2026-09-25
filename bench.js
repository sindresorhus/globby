import process from 'node:process';
import fs from 'node:fs';
import path from 'node:path';
import {temporaryDirectory} from 'tempy';
import * as globbyMainBranch from '@globby/main-branch';
import gs from 'glob-stream';
import fastGlob from 'fast-glob';
import {globby, globbySync, globbyStream} from './index.js';

// Resolves with the number of items in the stream, so the result of every run can be validated.
const countStream = stream => new Promise((resolve, reject) => {
	let count = 0;
	stream.on('data', () => {
		count++;
	}).on('error', reject).on('end', () => {
		resolve(count);
	});
});

const runners = [
	{
		name: 'globby async (working directory)',
		run: globby,
	},
	{
		name: 'globby async (upstream/main)',
		run: globbyMainBranch.globby,
	},
	{
		name: 'globby sync (working directory)',
		run: globbySync,
	},
	{
		name: 'globby sync (upstream/main)',
		run: globbyMainBranch.globbySync,
	},
	{
		name: 'globby stream (working directory)',
		run: patterns => countStream(globbyStream(patterns)),
	},
	{
		name: 'globby stream (upstream/main)',
		run: patterns => countStream(globbyMainBranch.globbyStream(patterns)),
	},
	{
		name: 'glob-stream',
		run: patterns => countStream(gs(patterns)),
	},
	{
		name: 'fast-glob async',
		run: fastGlob,
	},
	{
		name: 'fast-glob sync',
		run: fastGlob.sync,
	},
];

const benchs = [
	{
		name: 'negative globs (some files inside dir)',
		patterns: [
			'a/*',
			'!a/c*',
		],
		expectedCount: 400,
	},
	{
		name: 'negative globs (whole dir)',
		patterns: [
			'a/*',
			'!a/**',
		],
		expectedCount: 0,
	},
	{
		name: 'multiple positive globs',
		patterns: [
			'a/*',
			'b/*',
		],
		expectedCount: 1000,
	},
];

const createFixtures = directoryPath => {
	const directories = ['a', 'b']
		.map(directory => path.join(directoryPath, directory));

	for (const directory of directories) {
		fs.mkdirSync(directory);
		for (let i = 0; i < 500; i++) {
			fs.writeFileSync(path.join(directory, (i < 100 ? 'c' : 'd') + i), '');
		}
	}
};

// How many times a runner runs per sample.
const operations = 30;
const warmup = 3;
const samples = 20;

/* eslint-disable no-await-in-loop -- Sequential on purpose: each benchmark runs on its own. */
const measure = async ({name, run}, patterns, expectedCount) => {
	const throughputs = [];
	for (let sample = 0; sample < warmup + samples; sample++) {
		let totalCount = 0;
		const start = performance.now();
		for (let index = 0; index < operations; index++) {
			// Sequential on purpose: each run is timed on its own.
			const result = await run(patterns);
			totalCount += typeof result === 'number' ? result : result.length;
		}

		if (totalCount !== expectedCount * operations) {
			throw new Error(`"${name}" found ${totalCount / operations} files, expected: ${expectedCount}`);
		}

		if (sample < warmup) {
			continue;
		}

		const elapsed = performance.now() - start;
		throughputs.push(operations * 1000 / elapsed);
	}

	throughputs.sort((left, right) => left - right);
	const middle = throughputs.length / 2;
	return Math.round((throughputs[middle - 1] + throughputs[middle]) / 2);
};

const originalDirectory = process.cwd();
const fixtureDirectory = temporaryDirectory();
try {
	createFixtures(fixtureDirectory);
	process.chdir(fixtureDirectory);
	for (const {name, patterns, expectedCount} of benchs) {
		console.log(name);
		const results = [];
		for (const runner of runners) {
			results.push({name: runner.name, 'Median ops/s': await measure(runner, patterns, expectedCount)});
		}

		console.table(results);
	}
} finally {
	process.chdir(originalDirectory);
	fs.rmSync(fixtureDirectory, {recursive: true, force: true});
}
/* eslint-enable no-await-in-loop */
