// The crew's logs as one story: ids, order and gating, the cast and the places they name, and what the ending claims.
import assert from "node:assert/strict";
import { test } from "node:test";
import { storyProblems } from "./verify/story-check.ts";

test("the logs hold together as one story", () => {
	assert.deepEqual(storyProblems().problems, []);
});
