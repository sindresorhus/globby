import process from 'node:process';
import assert from 'node:assert/strict';
import test from 'node:test';
import {setEnvironmentVariables} from './_utilities.js';

for (const originalValue of [undefined, 'original']) {
	test(`repeated environment changes restore an ${originalValue === undefined ? 'absent' : 'existing'} value`, async t => {
		setEnvironmentVariables(t, {GLOBBY_TEST_ENVIRONMENT_RESTORE: originalValue});
		// eslint-disable-next-line node-test/consistent-test-context-name -- A distinct name identifies the nested test context.
		await t.test('override and remove the same variable', child => {
			setEnvironmentVariables(child, {GLOBBY_TEST_ENVIRONMENT_RESTORE: 'temporary'});
			setEnvironmentVariables(child, {GLOBBY_TEST_ENVIRONMENT_RESTORE: undefined});
			assert.equal(process.env.GLOBBY_TEST_ENVIRONMENT_RESTORE, undefined);
		});
		assert.equal(process.env.GLOBBY_TEST_ENVIRONMENT_RESTORE, originalValue);
	});
}
