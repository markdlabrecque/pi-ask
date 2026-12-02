import assert from "node:assert/strict";
import test from "node:test";
import { registerAskTool } from "../src/ask-tool.ts";
import { createInitialState } from "../src/state/create.ts";
import type { AskParams } from "../src/types.ts";
import {
	canUseDialogFlow,
	DIALOG_DONE_LABEL,
	runDialogAskFlow,
} from "../src/ui/dialog-flow.ts";

const CHECKED_SPEED_RE = /^✓ 1\. Speed/;
const UNCHECKED_SAFETY_RE = /^☐ 2\. Safety/;
const PREVIEW_TITLE_RE = /1\. Compact:\nA dense list/;
const FAST_PATH_RE = /Fast path/;
const HAS_UI = "hasUI";
const noop = () => {
	// intentional test callback
};
const dismissed = () => Promise.resolve(undefined);

type Reply = string | undefined | ((options: string[]) => string | undefined);

interface DialogCall {
	method: "select" | "input";
	options?: string[];
	title: string;
}

/** Fake dialog UI that answers each call from a script, in order. */
function scriptedUi(replies: Reply[]) {
	const calls: DialogCall[] = [];
	const next = (options?: string[]) => {
		if (replies.length === 0) {
			throw new Error("Unexpected dialog call");
		}
		const reply = replies.shift();
		return typeof reply === "function" ? reply(options ?? []) : reply;
	};
	return {
		calls,
		ui: {
			select(title: string, options: string[]) {
				calls.push({ method: "select", title, options });
				return Promise.resolve(next(options));
			},
			input(title: string) {
				calls.push({ method: "input", title });
				return Promise.resolve(next());
			},
		},
	};
}

const pick =
	(prefix: string) =>
	(options: string[]): string | undefined =>
		options.find((option) => option.includes(prefix));

function params(type: "single" | "multi" | "preview" = "single"): AskParams {
	return {
		title: "Clarify",
		questions: [
			{
				id: "goal",
				label: "Goal",
				prompt: "What should I optimize for?",
				type,
				options: [
					{ value: "speed", label: "Speed", preview: "Fast path" },
					{ value: "safety", label: "Safety", preview: "Careful path" },
				],
			},
		],
	};
}

test("single question returns the picked option in TUI result shape", async () => {
	const { ui } = scriptedUi([pick("Safety")]);

	const result = await runDialogAskFlow(ui, createInitialState(params()));

	assert.equal(result.cancelled, false);
	assert.equal(result.mode, "submit");
	assert.deepEqual(result.answers.goal, {
		values: ["safety"],
		labels: ["Safety"],
		indices: [2],
		customText: undefined,
		note: undefined,
		optionNotes: undefined,
	});
});

test("single question custom entry asks for text and returns it", async () => {
	const { calls, ui } = scriptedUi([pick("Type your own"), "Cost"]);

	const result = await runDialogAskFlow(ui, createInitialState(params()));

	assert.deepEqual(
		calls.map((call) => call.method),
		["select", "input"]
	);
	assert.deepEqual(result.answers.goal?.values, ["Cost"]);
	assert.equal(result.answers.goal?.customText, "Cost");
	assert.deepEqual(result.answers.goal?.indices, []);
});

test("multi question toggles options until Done and shows check marks", async () => {
	const { calls, ui } = scriptedUi([
		pick("Speed"),
		pick("Safety"),
		pick("Safety"),
		pick("Type your own"),
		"Cost",
		DIALOG_DONE_LABEL,
	]);

	const result = await runDialogAskFlow(
		ui,
		createInitialState(params("multi"))
	);

	const lastOptions = calls.at(-1)?.options ?? [];
	assert.match(lastOptions[0] ?? "", CHECKED_SPEED_RE);
	assert.match(lastOptions[1] ?? "", UNCHECKED_SAFETY_RE);
	assert.equal(lastOptions.at(-1), DIALOG_DONE_LABEL);
	assert.equal(result.cancelled, false);
	assert.deepEqual(result.answers.goal?.values, ["speed", "Cost"]);
	assert.deepEqual(result.answers.goal?.indices, [1]);
});

test("preview question shows preview text in the dialog title", async () => {
	const { calls, ui } = scriptedUi([pick("Compact")]);
	const previewParams: AskParams = {
		questions: [
			{
				id: "layout",
				prompt: "Which layout?",
				type: "preview",
				options: [
					{ value: "compact", label: "Compact", preview: "A dense list" },
					{ value: "roomy", label: "Roomy", preview: "Wide cards" },
				],
			},
		],
	};

	const result = await runDialogAskFlow(ui, createInitialState(previewParams));

	assert.match(calls[0]?.title ?? "", PREVIEW_TITLE_RE);
	assert.deepEqual(result.answers.layout?.values, ["compact"]);
	assert.equal(result.questions[0]?.type, "preview");
});

test("dismissing any dialog cancels the flow like the TUI, keeping earlier answers", async () => {
	const twoQuestions: AskParams = {
		questions: [
			...params().questions,
			{
				id: "scope",
				prompt: "Scope?",
				options: [{ value: "small", label: "Small" }],
			},
		],
	};
	const { ui } = scriptedUi([pick("Speed"), undefined]);

	const result = await runDialogAskFlow(ui, createInitialState(twoQuestions));

	assert.equal(result.cancelled, true);
	assert.equal(result.mode, "submit");
	assert.equal(result.questions.length, 2);
	assert.deepEqual(Object.keys(result.answers), ["goal"]);
});

test("dismissing a multi toggle loop keeps the options already toggled on", async () => {
	const { ui } = scriptedUi([pick("Speed"), undefined]);

	const result = await runDialogAskFlow(
		ui,
		createInitialState(params("multi"))
	);

	assert.equal(result.cancelled, true);
	assert.deepEqual(result.answers.goal?.values, ["speed"]);
});

test("dismissing the multi custom input keeps the options already toggled on", async () => {
	const { ui } = scriptedUi([pick("Speed"), pick("Type your own"), undefined]);

	const result = await runDialogAskFlow(
		ui,
		createInitialState(params("multi"))
	);

	assert.equal(result.cancelled, true);
	assert.deepEqual(result.answers.goal?.values, ["speed"]);
});

test("dismissing a multi toggle loop with nothing toggled keeps no answer", async () => {
	const { ui } = scriptedUi([undefined]);

	const result = await runDialogAskFlow(
		ui,
		createInitialState(params("multi"))
	);

	assert.equal(result.cancelled, true);
	assert.deepEqual(result.answers, {});
});

for (const type of ["single", "multi"] as const) {
	test(`${type} question titles omit option preview text`, async () => {
		const { calls, ui } = scriptedUi([undefined]);

		await runDialogAskFlow(ui, createInitialState(params(type)));

		assert.doesNotMatch(calls[0]?.title ?? "", FAST_PATH_RE);
	});
}

test("dismissing the custom text input cancels the flow", async () => {
	const { ui } = scriptedUi([pick("Type your own"), undefined]);

	const result = await runDialogAskFlow(ui, createInitialState(params()));

	assert.equal(result.cancelled, true);
});

test("dialog flow needs hasUI plus select and input", () => {
	const ui = { select: dismissed, input: dismissed };
	assert.equal(canUseDialogFlow({ [HAS_UI]: true, ui }), true);
	assert.equal(canUseDialogFlow({ [HAS_UI]: false, ui }), false);
	assert.equal(
		canUseDialogFlow({ [HAS_UI]: true, ui: { custom: noop } as never }),
		false
	);
});

test("ask tool answers through dialogs in RPC mode", async () => {
	const tools: Array<{ execute: (...args: unknown[]) => Promise<any> }> = [];
	registerAskTool({
		appendEntry: noop,
		registerTool(tool: unknown) {
			tools.push(tool as (typeof tools)[number]);
		},
	} as never);
	const { ui } = scriptedUi([pick("Speed")]);

	const result = await tools[0]?.execute("call-1", params(), undefined, noop, {
		[HAS_UI]: true,
		mode: "rpc",
		ui,
	});

	assert.equal(result.details.cancelled, false);
	assert.deepEqual(result.details.answers.goal.values, ["speed"]);
});
